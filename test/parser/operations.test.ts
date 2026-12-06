import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractOperations, operationIdModelBase } from '../../src/parser/operations.js';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { resolveOperations } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';
import { collectInlineEnumsFromOperations } from '../../src/parser/collect-inline-enums.js';
import type { ApiSpec, Enum, Service } from '../../src/ir/types.js';
import type { SchemaObject } from '../../src/parser/schemas.js';

describe('extractOperations', () => {
  it('groups operations by first path segment', () => {
    const paths = {
      '/users': {
        get: {
          operationId: 'listUsers',
          responses: { '200': { description: 'ok' } },
        },
      },
      '/organizations': {
        get: {
          operationId: 'listOrgs',
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services).toHaveLength(2);
    const names = services.map((s) => s.name).sort();
    expect(names).toEqual(['Organizations', 'Users']);
  });

  it('infers list for GET /resources', () => {
    const paths = {
      '/users': {
        get: {
          operationId: 'listUsers',
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].name).toBe('listUsers');
    expect(services[0].operations[0].httpMethod).toBe('get');
  });

  it('infers retrieve for GET /resources/{id}', () => {
    const paths = {
      '/users/{user_id}': {
        get: {
          operationId: 'getUser',
          parameters: [{ name: 'user_id', in: 'path' as const, required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].name).toBe('getUser');
    expect(services[0].operations[0].pathParams).toHaveLength(1);
    expect(services[0].operations[0].pathParams[0].name).toBe('user_id');
  });

  it('infers create for POST', () => {
    const paths = {
      '/users': {
        post: {
          operationId: 'createUser',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { name: { type: 'string' } } },
              },
            },
          },
          responses: { '201': { description: 'created' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].name).toBe('createUser');
    // POST without Idempotency-Key header param → spec-driven default is false
    expect(services[0].operations[0].injectIdempotencyKey).toBe(false);
    expect(services[0].operations[0].requestBody).toBeDefined();
  });

  it('infers update for PUT', () => {
    const paths = {
      '/users/{id}': {
        put: {
          operationId: 'updateUser',
          parameters: [{ name: 'id', in: 'path' as const, required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].name).toBe('updateUser');
  });

  it('infers delete for DELETE', () => {
    const paths = {
      '/users/{id}': {
        delete: {
          operationId: 'deleteUser',
          parameters: [{ name: 'id', in: 'path' as const, required: true, schema: { type: 'string' } }],
          responses: { '204': { description: 'deleted' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].name).toBe('deleteUser');
  });

  it('extracts error responses', () => {
    const paths = {
      '/users': {
        post: {
          operationId: 'createUser',
          responses: {
            '201': { description: 'created' },
            '400': {
              description: 'bad request',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { message: { type: 'string' } } },
                },
              },
            },
          },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].errors).toHaveLength(1);
    expect(services[0].operations[0].errors[0].statusCode).toBe(400);
  });

  it('detects pagination when cursor param present', () => {
    const paths = {
      '/users': {
        get: {
          operationId: 'listUsers',
          parameters: [{ name: 'cursor', in: 'query' as const, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].pagination).toBeDefined();
  });

  it('returns empty for undefined paths', () => {
    const { services, inlineModels } = extractOperations(undefined);
    expect(services).toEqual([]);
    expect(inlineModels).toEqual([]);
  });

  it('uses operationId for inline response type name', () => {
    const paths = {
      '/api_keys/validate': {
        post: {
          operationId: 'ApiKeysController_validateApiKey',
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { valid: { type: 'boolean' } } },
                },
              },
            },
          },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.response).toEqual({
      kind: 'model',
      name: 'ApiKeysValidateApiKeyResponse',
    });
  });

  it('falls back to path-based response name without operationId', () => {
    const paths = {
      '/widgets': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { items: { type: 'array', items: { type: 'string' } } } },
                },
              },
            },
          },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.response).toEqual({
      kind: 'model',
      name: 'WidgetsGetResponse',
    });
  });

  it('resolves $ref response to named model', () => {
    const paths = {
      '/users/{id}': {
        get: {
          operationId: 'getUser',
          parameters: [{ name: 'id', in: 'path' as const, required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/UserDto' },
                },
              },
            },
          },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.response).toEqual({ kind: 'model', name: 'UserDto' });
  });

  it('uses operationId for inline request body name', () => {
    const paths = {
      '/users': {
        post: {
          operationId: 'createUser',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { name: { type: 'string' } } },
              },
            },
          },
          responses: { '201': { description: 'created' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.requestBody).toEqual({ kind: 'model', name: 'CreateUserRequest' });
  });

  it('strips overload index `[N]` from operationId in derived names', () => {
    // NestJS emits operationIds like `Foo_bar[0]` for controller methods that
    // handle multiple routes. Without normalization the trailing digit leaks
    // into derived names: the operation method becomes `bar0`, the inline
    // request body becomes `Bar0Request`, and a oneOf variant becomes
    // `XBar0Request` — breaking name-based config references downstream.
    const paths = {
      '/things/authenticate': {
        post: {
          operationId: 'ThingsController_authenticate[0]',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { email: { type: 'string' } },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
                },
              },
            },
          },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    // The operation name is camelCased without the `[0]` suffix.
    expect(op.name).toBe('thingsControllerAuthenticate');
    // cleanSchemaName strips `Controller` (anywhere) and singularizes the
    // leading word, giving `ThingAuthenticate*` — but critically with no `0`.
    expect(op.requestBody).toEqual({ kind: 'model', name: 'ThingAuthenticateRequest' });
    expect(op.response).toEqual({ kind: 'model', name: 'ThingAuthenticateResponse' });
  });

  it('applies operationIdTransform after stripping overload index', () => {
    // The transform should receive the normalized id (without `[0]`) so its
    // own logic doesn't have to know about NestJS overload markers.
    const paths = {
      '/things/authenticate': {
        post: {
          operationId: 'ThingsController_authenticate[0]',
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const seen: string[] = [];
    const transform = (id: string): string => {
      seen.push(id);
      return id.split('_').pop()!;
    };
    const { services } = extractOperations(paths, transform);
    expect(seen).toEqual(['ThingsController_authenticate']);
    expect(services[0].operations[0].name).toBe('authenticate');
  });

  it('resolves $ref request body to named model', () => {
    const paths = {
      '/users': {
        post: {
          operationId: 'createUser',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateUserDto' },
              },
            },
          },
          responses: { '201': { description: 'created' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.requestBody).toEqual({ kind: 'model', name: 'CreateUserDto' });
  });

  it('sets requestBodyEncoding to form-data for multipart/form-data content type', () => {
    const paths = {
      '/uploads': {
        post: {
          operationId: 'uploadFile',
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  properties: {
                    file: { type: 'string', format: 'binary' },
                    name: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.requestBodyEncoding).toBe('form-data');
  });

  it('sets requestBodyEncoding to binary for application/octet-stream content type', () => {
    const paths = {
      '/files': {
        post: {
          operationId: 'uploadBinary',
          requestBody: {
            required: true,
            content: {
              'application/octet-stream': {},
            },
          },
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.requestBodyEncoding).toBe('binary');
  });

  it('default behavior camelCases the raw operationId', () => {
    const paths = {
      '/foo': {
        get: {
          operationId: 'FooController_bar',
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].name).toBe('fooControllerBar');
  });

  it('custom operationIdTransform replaces default logic', () => {
    const paths = {
      '/foo': {
        get: {
          operationId: 'FooController_bar',
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths, (id) => id.toLowerCase());
    expect(services[0].operations[0].name).toBe('foocontroller_bar');
  });

  it('identity operationIdTransform passes raw operationId through unchanged', () => {
    const paths = {
      '/foo': {
        get: {
          operationId: 'FooController_bar',
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths, (id) => id);
    expect(services[0].operations[0].name).toBe('FooController_bar');
  });

  it('carries the operationId verbatim beside the name the transform made of it', () => {
    const paths = {
      '/foo': {
        get: {
          operationId: 'FooController_bar[0]',
          responses: { '200': { description: 'ok' } },
        },
        post: {
          responses: { '201': { description: 'created' } },
        },
      },
    };

    const { services } = extractOperations(paths, (id) => id.replace(/Controller_/, '.').replace(/\[\d+\]$/, ''));
    const [named, pathNamed] = services[0].operations;
    // The transform (and the parser's own `[n]` stripping) shape `name`; the
    // id itself is kept as the document wrote it, overload marker included.
    expect(named.name).toBe('Foo.bar');
    expect(named.operationId).toBe('FooController_bar[0]');
    // A path-named operation has no key at all, not an undefined one.
    expect(pathNamed.name).toBe('create');
    expect('operationId' in pathNamed).toBe(false);
  });

  it('spells an acronym in capitals, which operationNaming: operationId reads as its own word (#472 review)', () => {
    const ok = { responses: { '200': { description: 'ok' } } };
    const paths = {
      '/sso/authorization-url': { get: { operationId: 'get-sso-authorization-url', ...ok } },
      '/m2m/apps': { post: { operationId: 'create_m2m_app', ...ok } },
      '/jwt/tokens': { post: { operationId: 'createJWTToken', ...ok } },
      '/pets/{petId}:adopt': {
        post: {
          operationId: 'pets:adopt',
          parameters: [{ name: 'petId', in: 'path' as const, required: true, schema: { type: 'string' } }],
          ...ok,
        },
      },
    };
    const resolve = (transform?: (id: string) => string) => {
      const { services } = extractOperations(paths, transform);
      const spec = {
        name: 'Pets',
        version: '1',
        baseUrl: '',
        services,
        models: [],
        enums: [],
        sdk: defaultSdkBehavior(),
      };
      const names = services.flatMap((s) => s.operations.map((o) => o.name));
      const resolved = resolveOperations(spec, undefined, undefined, 'operationId').map((r) => r.methodName);
      return { names, resolved };
    };

    // Without a transform the parser's camelCase keeps SSO, M2M and JWT in
    // capitals; the resolver reads each as a word of its own.
    expect(resolve()).toEqual({
      names: ['getSSOAuthorizationUrl', 'createM2MApp', 'createJWTToken', 'petsAdopt'],
      resolved: ['get_sso_authorization_url', 'create_m2m_app', 'create_jwt_token', 'pets_adopt'],
    });
    // An identity transform hands each id back as written; a snake_case id
    // is already the method name, and `:` is a separator, not a character
    // the method name keeps.
    expect(resolve((id) => id)).toEqual({
      names: ['get-sso-authorization-url', 'create_m2m_app', 'createJWTToken', 'pets:adopt'],
      resolved: ['get_sso_authorization_url', 'create_m2m_app', 'create_jwt_token', 'pets_adopt'],
    });
  });

  it('reads x-oagen-async extension', () => {
    const paths = {
      '/sync': {
        get: {
          operationId: 'syncOp',
          'x-oagen-async': false,
          responses: { '200': { description: 'ok' } },
        } as Record<string, unknown>,
      },
    };

    const { services } = extractOperations(paths as never);
    expect(services[0].operations[0].async).toBe(false);
  });

  it('omits async when extension not present', () => {
    const paths = {
      '/users': {
        get: {
          operationId: 'listUsers',
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].async).toBeUndefined();
  });

  it('uses OpenAPI tag for service name when present', () => {
    const paths = {
      '/auth/factors/enroll': {
        post: {
          operationId: 'enrollFactor',
          tags: ['multi-factor-auth'],
          responses: { '201': { description: 'created' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services).toHaveLength(1);
    expect(services[0].name).toBe('MultiFactorAuth');
  });

  it('groups operations with same tag into one service', () => {
    const paths = {
      '/auth/factors/enroll': {
        post: {
          operationId: 'enrollFactor',
          tags: ['multi-factor-auth'],
          responses: { '201': { description: 'created' } },
        },
      },
      '/auth/factors/{id}/verify': {
        post: {
          operationId: 'verifyFactor',
          tags: ['multi-factor-auth'],
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services).toHaveLength(1);
    expect(services[0].name).toBe('MultiFactorAuth');
    expect(services[0].operations).toHaveLength(2);
  });

  it('hoists default and example from a referenced component schema onto the param', () => {
    const paths = {
      '/organizations': {
        get: {
          operationId: 'listOrganizations',
          parameters: [
            {
              name: 'order',
              in: 'query' as const,
              required: false,
              schema: { $ref: '#/components/schemas/PaginationOrder' },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentSchemas = {
      PaginationOrder: {
        type: 'string',
        enum: ['desc', 'asc'],
        default: 'desc',
        example: 'desc',
      },
    };

    const { services } = extractOperations(paths, undefined, componentSchemas);
    const orderParam = services[0].operations[0].queryParams[0];
    expect(orderParam.name).toBe('order');
    expect(orderParam.default).toBe('desc');
    expect(orderParam.example).toBe('desc');
  });

  it('prefers param-level default over the referenced schema default', () => {
    const paths = {
      '/organizations': {
        get: {
          operationId: 'listOrganizations',
          parameters: [
            {
              name: 'order',
              in: 'query' as const,
              required: false,
              schema: { $ref: '#/components/schemas/PaginationOrder', default: 'asc' } as never,
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentSchemas = {
      PaginationOrder: { type: 'string', enum: ['desc', 'asc'], default: 'desc' },
    };

    const { services } = extractOperations(paths as never, undefined, componentSchemas);
    expect(services[0].operations[0].queryParams[0].default).toBe('asc');
  });

  it('leaves default undefined when neither param nor referenced schema sets one', () => {
    const paths = {
      '/organizations': {
        get: {
          operationId: 'listOrganizations',
          parameters: [
            {
              name: 'order',
              in: 'query' as const,
              required: false,
              schema: { $ref: '#/components/schemas/PaginationOrder' },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentSchemas = {
      PaginationOrder: { type: 'string', enum: ['desc', 'asc'] },
    };

    const { services } = extractOperations(paths, undefined, componentSchemas);
    expect(services[0].operations[0].queryParams[0].default).toBeUndefined();
  });

  it('falls back to the inline schema description when the param declares none', () => {
    const paths = {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [
            {
              name: 'petId',
              in: 'path' as const,
              required: true,
              schema: { type: 'string', description: 'The ID of the pet to retrieve' },
            },
          ],
          responses: { '204': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    const petIdParam = services[0].operations[0].pathParams[0];
    expect(petIdParam.name).toBe('petId');
    expect(petIdParam.description).toBe('The ID of the pet to retrieve');
  });

  it('prefers the param-level description over the inline schema description', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          parameters: [
            {
              name: 'fields',
              in: 'query' as const,
              required: false,
              description: 'The fields to include in the response',
              schema: { type: 'string', description: 'A comma-separated list of field names' },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].queryParams[0].description).toBe('The fields to include in the response');
  });

  it('hoists description from a referenced component schema onto the param', () => {
    const paths = {
      '/organizations': {
        get: {
          operationId: 'listOrganizations',
          parameters: [
            {
              name: 'order',
              in: 'query' as const,
              required: false,
              schema: { $ref: '#/components/schemas/PaginationOrder' },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentSchemas = {
      PaginationOrder: {
        type: 'string',
        enum: ['desc', 'asc'],
        description: 'Sort order for the returned list',
      },
    };

    const { services } = extractOperations(paths, undefined, componentSchemas);
    const orderParam = services[0].operations[0].queryParams[0];
    expect(orderParam.name).toBe('order');
    expect(orderParam.description).toBe('Sort order for the returned list');
  });

  it('falls through an empty param description to the schema description', () => {
    const paths = {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [
            {
              name: 'petId',
              in: 'path' as const,
              required: true,
              description: '',
              schema: { type: 'string', description: 'The ID of the pet to retrieve' },
            },
          ],
          responses: { '204': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].pathParams[0].description).toBe('The ID of the pet to retrieve');
  });

  it('leaves description undefined when every level in the chain is empty', () => {
    const paths = {
      '/organizations': {
        get: {
          operationId: 'listOrganizations',
          parameters: [
            {
              name: 'order',
              in: 'query' as const,
              required: false,
              description: '',
              schema: { $ref: '#/components/schemas/PaginationOrder', description: '' },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentSchemas = {
      PaginationOrder: { type: 'string', enum: ['desc', 'asc'], description: '' },
    };

    const { services } = extractOperations(paths, undefined, componentSchemas);
    expect(services[0].operations[0].queryParams[0].description).toBeUndefined();
  });

  it('resolves an operation-level parameter $ref into components/parameters', () => {
    const paths = {
      '/domains': {
        get: {
          operationId: 'domains/list',
          parameters: [{ $ref: '#/components/parameters/PaginationLimit' }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentParameters = {
      PaginationLimit: {
        in: 'query',
        name: 'limit',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: 100 },
        description: 'Number of items to return.',
      },
    };

    const { services } = extractOperations(paths, undefined, undefined, componentParameters);
    const queryParams = services[0].operations[0].queryParams;
    expect(queryParams).toHaveLength(1);
    expect(queryParams[0].name).toBe('limit');
    expect(queryParams[0].description).toBe('Number of items to return.');
  });

  it('resolves a path-level parameter $ref shared across an operation', () => {
    const paths = {
      '/logs': {
        parameters: [
          { $ref: '#/components/parameters/PaginationAfter' },
          { $ref: '#/components/parameters/PaginationBefore' },
        ],
        get: {
          operationId: 'logs/list',
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentParameters = {
      PaginationAfter: { in: 'query', name: 'after', required: false, schema: { type: 'string' } },
      PaginationBefore: { in: 'query', name: 'before', required: false, schema: { type: 'string' } },
    };

    const { services } = extractOperations(paths, undefined, undefined, componentParameters);
    const queryParamNames = services[0].operations[0].queryParams.map((p) => p.name);
    expect(queryParamNames).toEqual(['after', 'before']);
  });

  it('lets an operation-level parameter override a path-level one with the same name and location', () => {
    const paths = {
      '/logs': {
        parameters: [
          { $ref: '#/components/parameters/PaginationLimit' },
          { in: 'query' as const, name: 'order', required: false, schema: { type: 'string' } },
        ],
        get: {
          operationId: 'logs/list',
          parameters: [
            {
              in: 'query' as const,
              name: 'limit',
              required: true,
              schema: { type: 'integer' },
              description: 'Overridden.',
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentParameters = {
      PaginationLimit: { in: 'query', name: 'limit', required: false, schema: { type: 'integer' } },
    };

    const { services } = extractOperations(paths, undefined, undefined, componentParameters);
    const queryParams = services[0].operations[0].queryParams;
    // One `limit`, not two, and the operation-level definition wins.
    expect(queryParams.map((p) => p.name)).toEqual(['limit', 'order']);
    expect(queryParams[0].required).toBe(true);
    expect(queryParams[0].description).toBe('Overridden.');
  });

  it('throws when a parameter $ref cannot be resolved against components/parameters', () => {
    const paths = {
      '/domains': {
        get: {
          operationId: 'domains/list',
          parameters: [{ $ref: '#/components/parameters/Missing' }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    expect(() => extractOperations(paths, undefined, undefined, {})).toThrow(/Missing/);
  });

  it('decodes JSON-Pointer-escaped component names in a parameter $ref', () => {
    const paths = {
      '/domains': {
        get: {
          operationId: 'domains/list',
          parameters: [{ $ref: '#/components/parameters/Pagination~1Limit' }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentParameters = {
      'Pagination/Limit': { in: 'query', name: 'limit', required: false, schema: { type: 'integer' } },
    };

    const { services } = extractOperations(paths, undefined, undefined, componentParameters);
    expect(services[0].operations[0].queryParams[0].name).toBe('limit');
  });

  it('rejects a parameter $ref that points outside components/parameters', () => {
    const paths = {
      '/domains': {
        get: {
          operationId: 'domains/list',
          parameters: [{ $ref: '#/components/schemas/Limit' }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentParameters = {
      Limit: { in: 'query', name: 'limit', required: false, schema: { type: 'integer' } },
    };

    expect(() => extractOperations(paths, undefined, undefined, componentParameters)).toThrow(
      /Unresolved parameter \$ref/,
    );
  });

  it('follows a chained parameter $ref (a component that itself is a $ref)', () => {
    const paths = {
      '/domains': {
        get: {
          operationId: 'domains/list',
          parameters: [{ $ref: '#/components/parameters/LimitAlias' }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentParameters = {
      LimitAlias: { $ref: '#/components/parameters/PaginationLimit' },
      PaginationLimit: { in: 'query', name: 'limit', required: false, schema: { type: 'integer' } },
    };

    const { services } = extractOperations(paths, undefined, undefined, componentParameters);
    expect(services[0].operations[0].queryParams[0].name).toBe('limit');
  });

  it('throws on a circular parameter $ref chain', () => {
    const paths = {
      '/domains': {
        get: {
          operationId: 'domains/list',
          parameters: [{ $ref: '#/components/parameters/A' }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };
    const componentParameters = {
      A: { $ref: '#/components/parameters/B' },
      B: { $ref: '#/components/parameters/A' },
    };

    expect(() => extractOperations(paths, undefined, undefined, componentParameters)).toThrow(/Circular/);
  });

  it('extracts cookie parameters', () => {
    const paths = {
      '/users': {
        get: {
          operationId: 'listUsers',
          parameters: [{ name: 'session', in: 'cookie' as const, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].cookieParams).toHaveLength(1);
    expect(services[0].operations[0].cookieParams![0].name).toBe('session');
  });

  it('sets requestBodyEncoding to form-urlencoded for application/x-www-form-urlencoded', () => {
    const paths = {
      '/token': {
        post: {
          operationId: 'getToken',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  properties: {
                    grant_type: { type: 'string' },
                    code: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.requestBodyEncoding).toBe('form-urlencoded');
  });

  it('POST with Idempotency-Key header param sets injectIdempotencyKey to true', () => {
    const paths = {
      '/payments': {
        post: {
          operationId: 'createPayment',
          parameters: [{ name: 'Idempotency-Key', in: 'header' as const, required: false, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { amount: { type: 'integer' } } },
              },
            },
          },
          responses: { '201': { description: 'created' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.injectIdempotencyKey).toBe(true);
    // Idempotency-Key should be stripped from headerParams
    expect(op.headerParams.some((p) => p.name.toLowerCase() === 'idempotency-key')).toBe(false);
  });

  it('POST without Idempotency-Key header sets injectIdempotencyKey to false', () => {
    const paths = {
      '/payments': {
        post: {
          operationId: 'createPayment',
          responses: { '201': { description: 'created' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].injectIdempotencyKey).toBe(false);
  });

  it('extracts HEAD method operations', () => {
    const paths = {
      '/users/{id}': {
        head: {
          operationId: 'checkUser',
          parameters: [{ name: 'id', in: 'path' as const, required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'exists' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].httpMethod).toBe('head');
    expect(services[0].operations[0].name).toBe('checkUser');
  });

  it('extracts OPTIONS method operations', () => {
    const paths = {
      '/cors': {
        options: {
          operationId: 'corsCheck',
          responses: { '204': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].httpMethod).toBe('options');
  });

  it('extracts TRACE method operations', () => {
    const paths = {
      '/debug': {
        trace: {
          operationId: 'debugTrace',
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].httpMethod).toBe('trace');
  });

  it('collects multiple 2xx responses with successResponses', () => {
    const paths = {
      '/resources': {
        post: {
          operationId: 'createResource',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Resource' } } },
            },
            '201': {
              description: 'created',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Resource' } } },
            },
          },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    // Primary response is 200's type (lowest 2xx with body)
    expect(op.response).toEqual({ kind: 'model', name: 'Resource' });
    // Multiple 2xx → successResponses populated
    expect(op.successResponses).toHaveLength(2);
    expect(op.successResponses![0].statusCode).toBe(200);
    expect(op.successResponses![1].statusCode).toBe(201);
  });

  it('omits successResponses for single 2xx response', () => {
    const paths = {
      '/resources/{id}': {
        get: {
          operationId: 'getResource',
          parameters: [{ name: 'id', in: 'path' as const, required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Resource' } } },
            },
          },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services[0].operations[0].successResponses).toBeUndefined();
  });

  it('200 + 204 (no content) → primary is 200, successResponses contains both', () => {
    const paths = {
      '/resources': {
        post: {
          operationId: 'createResource',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Resource' } } },
            },
            '204': { description: 'no content' },
          },
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.response).toEqual({ kind: 'model', name: 'Resource' });
    expect(op.successResponses).toHaveLength(2);
  });

  it('falls back to path segment when no tag', () => {
    const paths = {
      '/widgets': {
        get: {
          operationId: 'listWidgets',
          responses: { '200': { description: 'ok' } },
        },
      },
      '/widgets/{id}': {
        get: {
          operationId: 'getWidget',
          parameters: [{ name: 'id', in: 'path' as const, required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(services).toHaveLength(1);
    expect(services[0].name).toBe('Widgets');
    expect(services[0].operations).toHaveLength(2);
  });

  describe('x-mutually-exclusive-parameter-groups', () => {
    it('parses a required group with two variants', () => {
      const paths = {
        '/resources': {
          get: {
            operationId: 'listResources',
            parameters: [
              { name: 'parent_resource_id', in: 'query' as const, required: false, schema: { type: 'string' } },
              { name: 'parent_resource_type_slug', in: 'query' as const, required: false, schema: { type: 'string' } },
              {
                name: 'parent_resource_external_id',
                in: 'query' as const,
                required: false,
                schema: { type: 'string' },
              },
            ],
            responses: { '200': { description: 'ok' } },
            'x-mutually-exclusive-parameter-groups': {
              parent_resource: {
                optional: false,
                variants: {
                  by_id: ['parent_resource_id'],
                  by_external_id: ['parent_resource_type_slug', 'parent_resource_external_id'],
                },
              },
            },
          } as Record<string, unknown>,
        },
      };

      const { services } = extractOperations(paths as never);
      const op = services[0].operations[0];

      expect(op.parameterGroups).toBeDefined();
      expect(op.parameterGroups).toHaveLength(1);

      const group = op.parameterGroups![0];
      expect(group.name).toBe('parent_resource');
      expect(group.optional).toBe(false);
      expect(group.variants).toHaveLength(2);

      expect(group.variants[0].name).toBe('by_id');
      expect(group.variants[0].parameters).toHaveLength(1);
      expect(group.variants[0].parameters[0].name).toBe('parent_resource_id');

      expect(group.variants[1].name).toBe('by_external_id');
      expect(group.variants[1].parameters).toHaveLength(2);
      expect(group.variants[1].parameters[0].name).toBe('parent_resource_type_slug');
      expect(group.variants[1].parameters[1].name).toBe('parent_resource_external_id');

      // Verify object identity: grouped params are the same objects as in queryParams
      expect(group.variants[0].parameters[0]).toBe(op.queryParams.find((p) => p.name === 'parent_resource_id'));
      expect(group.variants[1].parameters[0]).toBe(op.queryParams.find((p) => p.name === 'parent_resource_type_slug'));
    });

    it('parses an optional group', () => {
      const paths = {
        '/resources': {
          get: {
            operationId: 'listResources',
            parameters: [
              { name: 'filter_a', in: 'query' as const, required: false, schema: { type: 'string' } },
              { name: 'filter_b', in: 'query' as const, required: false, schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'ok' } },
            'x-mutually-exclusive-parameter-groups': {
              filter: {
                optional: true,
                variants: {
                  by_a: ['filter_a'],
                  by_b: ['filter_b'],
                },
              },
            },
          } as Record<string, unknown>,
        },
      };

      const { services } = extractOperations(paths as never);
      const group = services[0].operations[0].parameterGroups![0];
      expect(group.optional).toBe(true);
    });

    it('omits parameterGroups when extension is absent', () => {
      const paths = {
        '/users': {
          get: {
            operationId: 'listUsers',
            parameters: [{ name: 'status', in: 'query' as const, schema: { type: 'string' } }],
            responses: { '200': { description: 'ok' } },
          },
        },
      };

      const { services } = extractOperations(paths);
      expect(services[0].operations[0].parameterGroups).toBeUndefined();
    });

    it('throws on unknown parameter name in variant', () => {
      const paths = {
        '/resources': {
          get: {
            operationId: 'listResources',
            parameters: [{ name: 'real_param', in: 'query' as const, schema: { type: 'string' } }],
            responses: { '200': { description: 'ok' } },
            'x-mutually-exclusive-parameter-groups': {
              group: {
                optional: false,
                variants: {
                  v1: ['real_param'],
                  v2: ['nonexistent_param'],
                },
              },
            },
          } as Record<string, unknown>,
        },
      };

      expect(() => extractOperations(paths as never)).toThrow(/nonexistent_param/);
    });

    it('throws on group with zero variants', () => {
      const paths = {
        '/resources': {
          get: {
            operationId: 'listResources',
            parameters: [],
            responses: { '200': { description: 'ok' } },
            'x-mutually-exclusive-parameter-groups': {
              empty: {
                optional: false,
                variants: {},
              },
            },
          } as Record<string, unknown>,
        },
      };

      expect(() => extractOperations(paths as never)).toThrow(/zero variants/);
    });

    it('throws when optional is not a boolean', () => {
      const paths = {
        '/resources': {
          get: {
            operationId: 'listResources',
            parameters: [{ name: 'a', in: 'query' as const, schema: { type: 'string' } }],
            responses: { '200': { description: 'ok' } },
            'x-mutually-exclusive-parameter-groups': {
              group: {
                optional: 'yes',
                variants: { v1: ['a'] },
              },
            },
          } as Record<string, unknown>,
        },
      };

      expect(() => extractOperations(paths as never)).toThrow(/expected a boolean/);
    });

    it('grouped params remain in queryParams for wire compatibility', () => {
      const paths = {
        '/resources': {
          get: {
            operationId: 'listResources',
            parameters: [
              { name: 'parent_id', in: 'query' as const, required: false, schema: { type: 'string' } },
              { name: 'filter', in: 'query' as const, required: false, schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'ok' } },
            'x-mutually-exclusive-parameter-groups': {
              parent: {
                optional: false,
                variants: { by_id: ['parent_id'] },
              },
            },
          } as Record<string, unknown>,
        },
      };

      const { services } = extractOperations(paths as never);
      const op = services[0].operations[0];
      // parent_id should still be in queryParams
      expect(op.queryParams.some((p) => p.name === 'parent_id')).toBe(true);
      // non-grouped params should also remain
      expect(op.queryParams.some((p) => p.name === 'filter')).toBe(true);
    });
  });

  describe('discriminated-union request bodies', () => {
    // Models POST /agents/credentials/validate: a `oneOf` of inline objects
    // pinned by a string-const `type` discriminator (api_key | access_token).
    const validatePaths = {
      '/agents/credentials/validate': {
        post: {
          operationId: 'AgentAdminController_validateCredential',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  discriminator: { propertyName: 'type' },
                  oneOf: [
                    {
                      type: 'object',
                      properties: {
                        type: {
                          type: 'string',
                          const: 'api_key',
                          description: 'The kind of credential being validated.',
                        },
                        credential: { type: 'string', minLength: 1 },
                      },
                      required: ['type', 'credential'],
                    },
                    {
                      type: 'object',
                      properties: {
                        type: { type: 'string', const: 'access_token' },
                        credential: { type: 'string', minLength: 1 },
                        audience: { type: 'string', minLength: 1 },
                      },
                      required: ['type', 'credential'],
                    },
                  ],
                },
              },
            },
          },
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    it('folds an inline-object discriminated union into a spreadable model', () => {
      const { services, inlineModels } = extractOperations(validatePaths as never);
      const op = services[0].operations[0];

      // The body is a model (whose fields spread into method args), not a union.
      expect(op.requestBody?.kind).toBe('model');
      const model = inlineModels.find((m) => op.requestBody?.kind === 'model' && m.name === op.requestBody.name);
      expect(model).toBeDefined();

      const byName = Object.fromEntries(model!.fields.map((f) => [f.name, f]));
      expect(Object.keys(byName).sort()).toEqual(['audience', 'credential', 'type']);

      // The discriminator collapses to an enum of the pinned const values and is
      // always required.
      expect(byName.type.required).toBe(true);
      expect(byName.type.type.kind).toBe('enum');
      if (byName.type.type.kind === 'enum') {
        expect(byName.type.type.values).toEqual(['api_key', 'access_token']);
      }

      // `credential` is required in every variant → required; `audience` is only
      // present on one variant → optional.
      expect(byName.credential.required).toBe(true);
      expect(byName.audience.required).toBe(false);
    });

    it('leaves an undiscriminated oneOf body as a union', () => {
      const paths = {
        '/things': {
          post: {
            operationId: 'ThingController_create',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
                      { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] },
                    ],
                  },
                },
              },
            },
            responses: { '200': { description: 'ok' } },
          },
        },
      };
      const { services } = extractOperations(paths as never);
      // No explicit discriminator → existing union behavior is preserved.
      expect(services[0].operations[0].requestBody?.kind).toBe('union');
    });

    it("reads a discriminated oneOf body's mapping targets as a field's inline union does, `#/components/schemas/` stripped (#458 review)", () => {
      const paths = {
        '/pets': {
          post: {
            operationId: 'createPet',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    oneOf: [{ $ref: '#/components/schemas/Cat' }, { $ref: '#/components/schemas/Dog' }],
                    discriminator: {
                      propertyName: 'kind',
                      mapping: { cat: '#/components/schemas/Cat', dog: 'Dog' },
                    },
                  },
                },
              },
            },
            responses: { '204': { description: 'created' } },
          },
        },
      };
      const { services } = extractOperations(paths as never);
      expect(services[0].operations[0].requestBody).toEqual({
        kind: 'union',
        variants: [
          { kind: 'model', name: 'Cat' },
          { kind: 'model', name: 'Dog' },
        ],
        compositionKind: 'oneOf',
        discriminator: { property: 'kind', mapping: { cat: 'Cat', dog: 'Dog' } },
      });
    });
  });

  describe('x-mutually-exclusive-body-groups', () => {
    const buildPaths = (extension: Record<string, unknown>) => ({
      '/users': {
        post: {
          operationId: 'createUser',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    {
                      type: 'object',
                      properties: { email: { type: 'string' } },
                      required: ['email'],
                    },
                    {
                      oneOf: [
                        { type: 'object' },
                        {
                          type: 'object',
                          properties: { password: { type: 'string' } },
                          required: ['password'],
                        },
                        {
                          type: 'object',
                          properties: {
                            password_hash: { type: 'string' },
                            password_hash_type: { type: 'string', enum: ['bcrypt', 'ssha256'] },
                            password_salt_position: { type: 'string', enum: ['prefix', 'suffix'] },
                          },
                          required: ['password_hash', 'password_hash_type'],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
          responses: { '201': { description: 'created' } },
          'x-mutually-exclusive-body-groups': extension,
        } as Record<string, unknown>,
      },
    });

    it('parses optionalFields into variant optionalParameters', () => {
      const paths = buildPaths({
        password: {
          optional: true,
          variants: {
            plaintext: ['password'],
            hashed: ['password_hash', 'password_hash_type', 'password_salt_position'],
          },
          optionalFields: {
            hashed: ['password_salt_position'],
          },
        },
      });

      const { services } = extractOperations(paths as never);
      const group = services[0].operations[0].parameterGroups![0];

      const plaintext = group.variants[0];
      expect(plaintext.name).toBe('plaintext');
      expect(plaintext.optionalParameters).toBeUndefined();

      const hashed = group.variants[1];
      expect(hashed.name).toBe('hashed');
      expect(hashed.parameters.map((p) => p.name)).toEqual([
        'password_hash',
        'password_hash_type',
        'password_salt_position',
      ]);
      expect(hashed.optionalParameters).toEqual(['password_salt_position']);
    });

    it('ignores optionalFields entries that are not variant members', () => {
      const paths = buildPaths({
        password: {
          optional: true,
          variants: {
            plaintext: ['password'],
            hashed: ['password_hash', 'password_hash_type'],
          },
          optionalFields: { hashed: ['not_a_member'], plaintext: 'bogus' },
        },
      });

      const { services } = extractOperations(paths as never);
      const group = services[0].operations[0].parameterGroups![0];
      expect(group.variants[0].optionalParameters).toBeUndefined();
      expect(group.variants[1].optionalParameters).toBeUndefined();
    });
  });
});

describe('body-owned query parameters', () => {
  const ok = { '200': { description: 'ok' } };
  const tokenBody = {
    type: 'object',
    properties: {
      client_id: { type: 'string' },
      client_secret: { type: 'string' },
      code: { type: 'string' },
      grant_type: { type: 'string', enum: ['authorization_code'] },
      subject_token: { type: 'string' },
    },
    required: ['client_id', 'client_secret', 'grant_type'],
  };
  const duplicatedQuery = [
    { name: 'client_id', in: 'query' as const, required: true, schema: { type: 'string' } },
    { name: 'client_secret', in: 'query' as const, required: true, schema: { type: 'string' } },
    { name: 'code', in: 'query' as const, required: false, schema: { type: 'string' } },
    {
      name: 'grant_type',
      in: 'query' as const,
      required: true,
      schema: { type: 'string', enum: ['authorization_code'] },
    },
    { name: 'trace', in: 'query' as const, required: false, schema: { type: 'string' } },
  ];

  it('drops query params a POST body also declares, keeping the rest', () => {
    const paths = {
      '/sso/token': {
        post: {
          operationId: 'SsoController_token',
          parameters: duplicatedQuery,
          requestBody: { required: true, content: { 'application/json': { schema: tokenBody } } },
          responses: ok,
        },
      },
    };

    const { services, inlineModels } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.queryParams.map((p) => p.name)).toEqual(['trace']);
    expect(op.bodyOwnedQueryParams?.map((p) => p.name)).toEqual(['client_id', 'client_secret', 'code', 'grant_type']);
    // The body keeps every field, so the SDK signature still exposes `code`.
    expect(op.requestBody).toEqual({ kind: 'model', name: 'SSOTokenRequest' });
    const bodyModel = inlineModels.find((m) => m.name === 'SSOTokenRequest');
    expect(bodyModel?.fields.map((f) => f.name)).toEqual([
      'client_id',
      'client_secret',
      'code',
      'grant_type',
      'subject_token',
    ]);
  });

  it('resolves $ref and allOf bodies when deciding ownership', () => {
    const componentSchemas = {
      TokenBase: { type: 'object', properties: { client_id: { type: 'string' }, client_secret: { type: 'string' } } },
      TokenQueryDto: {
        allOf: [
          { $ref: '#/components/schemas/TokenBase' },
          { type: 'object', properties: { code: { type: 'string' } } },
        ],
      },
    };
    const paths = {
      '/sso/token': {
        post: {
          operationId: 'SsoController_token',
          parameters: duplicatedQuery,
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TokenQueryDto' } } },
          },
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths, undefined, componentSchemas);
    const op = services[0].operations[0];
    // grant_type is not a body property here, so it stays a query param.
    expect(op.queryParams.map((p) => p.name)).toEqual(['grant_type', 'trace']);
    expect(op.bodyOwnedQueryParams?.map((p) => p.name)).toEqual(['client_id', 'client_secret', 'code']);
  });

  it('keeps every query param on methods without a body', () => {
    const paths = {
      '/sso/token': {
        get: {
          operationId: 'SsoController_tokenInfo',
          parameters: duplicatedQuery,
          responses: ok,
        },
        delete: {
          operationId: 'SsoController_revoke',
          parameters: duplicatedQuery,
          requestBody: { required: true, content: { 'application/json': { schema: tokenBody } } },
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths);
    for (const op of services[0].operations) {
      expect(op.queryParams.map((p) => p.name)).toEqual(['client_id', 'client_secret', 'code', 'grant_type', 'trace']);
      expect(op.bodyOwnedQueryParams).toBeUndefined();
    }
  });

  it('leaves POST query params alone when the body shares no names', () => {
    const paths = {
      '/users/{user_id}/connected_accounts/{slug}': {
        post: {
          operationId: 'ConnectedAccountsController_create',
          parameters: [
            { name: 'user_id', in: 'path' as const, required: true, schema: { type: 'string' } },
            { name: 'slug', in: 'path' as const, required: true, schema: { type: 'string' } },
            { name: 'organization_id', in: 'query' as const, required: false, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { scopes: { type: 'array', items: { type: 'string' } } } },
              },
            },
          },
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.queryParams.map((p) => p.name)).toEqual(['organization_id']);
    expect(op.bodyOwnedQueryParams).toBeUndefined();
    expect(op.pathParams.map((p) => p.name)).toEqual(['user_id', 'slug']);
  });
});

describe('body-owned query parameters keep their inline enums', () => {
  it('still promotes an inline enum declared only by a body-owned query param', () => {
    const paths = {
      '/sso/token': {
        post: {
          operationId: 'SsoController_token',
          parameters: [
            {
              name: 'grant_type',
              in: 'query' as const,
              required: true,
              schema: {
                type: 'string',
                enum: ['authorization_code', 'urn:ietf:params:oauth:grant-type:token-exchange'],
              },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { grant_type: { type: 'string' }, code: { type: 'string' } } },
              },
            },
          },
          responses: { '200': { description: 'ok' } },
        },
      },
    };

    const { services, componentSites } = extractOperations(paths);
    const op = services[0].operations[0];
    expect(op.queryParams).toEqual([]);
    expect(op.bodyOwnedQueryParams?.map((p) => p.name)).toEqual(['grant_type']);

    // The published SDKs already ship this enum under the query-derived name;
    // dropping the declaration from queryParams must not remove the type.
    const enums: Enum[] = [];
    collectInlineEnumsFromOperations(services, enums, componentSites);
    expect(enums.map((e) => e.name)).toEqual(['SSOGrantType']);
    expect(enums[0].values.map((v) => v.value)).toEqual([
      'authorization_code',
      'urn:ietf:params:oauth:grant-type:token-exchange',
    ]);
  });
});

describe('body-owned query parameters: composition, groups, and body refs', () => {
  const ok = { '200': { description: 'ok' } };
  const q = (name: string) => ({ name, in: 'query' as const, required: false, schema: { type: 'string' } });
  const obj = (...names: string[]): SchemaObject => ({
    type: 'object',
    properties: Object.fromEntries(names.map((n) => [n, { type: 'string' }])),
  });
  const jsonBody = (schema: SchemaObject) => ({ required: true, content: { 'application/json': { schema } } });

  it('only treats properties every oneOf alternative declares as body-owned', () => {
    const paths = {
      '/sso/token': {
        post: {
          operationId: 'SsoController_token',
          parameters: [q('client_id'), q('code'), q('subject_token')],
          requestBody: jsonBody({
            oneOf: [obj('client_id', 'code'), obj('client_id', 'subject_token'), { type: 'null' }],
          }),
          responses: ok,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    // `code` and `subject_token` each live on one branch only; a caller on the
    // other branch would have nowhere to send them, so they stay in the query.
    expect(op.queryParams.map((p) => p.name)).toEqual(['code', 'subject_token']);
    expect(op.bodyOwnedQueryParams?.map((p) => p.name)).toEqual(['client_id']);
  });

  it('sets a null alternative aside however it is spelled, the body typed nullable (#394)', () => {
    const extract = (nullVariant: SchemaObject) =>
      extractOperations({
        '/sso/token': {
          post: {
            operationId: 'SsoController_token',
            parameters: [q('client_id'), q('code'), q('subject_token')],
            requestBody: jsonBody({
              oneOf: [obj('client_id', 'code'), obj('client_id', 'subject_token'), nullVariant],
            }),
            responses: ok,
          },
        },
        '/sso/logout': {
          post: {
            operationId: 'SsoController_logout',
            parameters: [q('session_id')],
            requestBody: jsonBody({ oneOf: [obj('session_id'), nullVariant] }),
            responses: ok,
          },
        },
      });
    const expected = extract({ type: 'null' });
    const [token, logout] = expected.services[0].operations;
    expect(token.requestBody).toEqual({
      kind: 'nullable',
      inner: {
        kind: 'union',
        variants: [
          { kind: 'model', name: 'SSOTokenRequest' },
          { kind: 'model', name: 'SSOTokenRequestWithSubjectToken' },
        ],
        compositionKind: 'oneOf',
      },
    });
    expect(token.bodyOwnedQueryParams?.map((p) => p.name)).toEqual(['client_id']);
    expect(logout.requestBody).toEqual({
      kind: 'nullable',
      inner: { kind: 'union', variants: [{ kind: 'model', name: 'SSOLogoutRequest' }], compositionKind: 'oneOf' },
    });
    expect(logout.bodyOwnedQueryParams?.map((p) => p.name)).toEqual(['session_id']);
    for (const spelling of [{ const: null }, { enum: [null] }]) {
      expect(extract(spelling), JSON.stringify(spelling)).toEqual(expected);
    }
  });

  it('unions allOf members and intersects anyOf alternatives', () => {
    const paths = {
      '/sso/token': {
        post: {
          operationId: 'SsoController_token',
          parameters: [q('client_id'), q('code'), q('subject_token')],
          requestBody: jsonBody({ allOf: [obj('client_id'), { anyOf: [obj('code'), obj('code', 'subject_token')] }] }),
          responses: ok,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op.queryParams.map((p) => p.name)).toEqual(['subject_token']);
    expect(op.bodyOwnedQueryParams?.map((p) => p.name)).toEqual(['client_id', 'code']);
  });

  it('leaves x-mutually-exclusive-parameter-groups members as query parameters', () => {
    const paths = {
      '/authorization/resources': {
        post: {
          operationId: 'AuthorizationController_create',
          parameters: [q('parent_resource_id'), q('parent_external_id')],
          requestBody: jsonBody(obj('parent_resource_id', 'name')),
          'x-mutually-exclusive-parameter-groups': {
            parent: {
              optional: true,
              variants: { by_id: ['parent_resource_id'], by_external_id: ['parent_external_id'] },
            },
          },
          responses: ok,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op.queryParams.map((p) => p.name)).toEqual(['parent_resource_id', 'parent_external_id']);
    expect(op.bodyOwnedQueryParams).toBeUndefined();
    expect(op.parameterGroups).toHaveLength(1);
    expect(op.parameterGroups![0].variants.map((v) => v.parameters.map((p) => p.name))).toEqual([
      ['parent_resource_id'],
      ['parent_external_id'],
    ]);
  });

  it('resolves components/requestBodies refs before deciding ownership', () => {
    const componentRequestBodies = { TokenBody: jsonBody(obj('client_id', 'code')) };
    const paths = {
      '/sso/token': {
        post: {
          operationId: 'SsoController_token',
          parameters: [q('client_id'), q('code'), q('trace')],
          requestBody: { $ref: '#/components/requestBodies/TokenBody' },
          responses: ok,
        },
      },
    };

    const op = extractOperations(paths, undefined, undefined, undefined, componentRequestBodies).services[0]
      .operations[0];
    expect(op.queryParams.map((p) => p.name)).toEqual(['trace']);
    expect(op.bodyOwnedQueryParams?.map((p) => p.name)).toEqual(['client_id', 'code']);
    // The referenced body is extracted too — previously a $ref body was dropped.
    expect(op.requestBody).toEqual({ kind: 'model', name: 'SSOTokenRequest' });
  });

  it('fails loudly on an unresolvable components/requestBodies ref', () => {
    const paths = {
      '/sso/token': {
        post: {
          operationId: 'SsoController_token',
          requestBody: { $ref: '#/components/requestBodies/Missing' },
          responses: ok,
        },
      },
    };

    expect(() => extractOperations(paths)).toThrow(/Unresolved request body \$ref/);
  });
});

describe('extractOperations – parameter `examples` (issue #189)', () => {
  const ok = { '200': { description: 'ok' } };
  const projected = (params: Array<{ name: string; example?: unknown; examples?: unknown[] }>) =>
    params.map(({ name, example, examples }) => ({ name, example, examples }));

  it('fills a param example from its schema examples list', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          parameters: [
            { name: 'species', in: 'query' as const, schema: { type: 'string', examples: ['dog', 'cat'] } },
            { name: 'color', in: 'query' as const, schema: { type: 'string', example: 'brown' } },
          ],
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths);
    const { queryParams } = services[0].operations[0];
    expect(projected(queryParams)).toMatchInlineSnapshot(`
      [
        {
          "example": "dog",
          "examples": [
            "dog",
            "cat",
          ],
          "name": "species",
        },
        {
          "example": "brown",
          "examples": undefined,
          "name": "color",
        },
      ]
    `);
    expect(queryParams[1]).not.toHaveProperty('examples');
  });

  it('prefers an explicit example over the examples list for the single value', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          parameters: [
            {
              name: 'on_param',
              in: 'query' as const,
              example: 'param',
              schema: { type: 'string', example: 'schema', examples: ['list'] },
            },
            {
              name: 'on_schema',
              in: 'query' as const,
              schema: { type: 'string', example: 'schema', examples: ['list'] },
            },
          ],
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(projected(services[0].operations[0].queryParams)).toEqual([
      { name: 'on_param', example: 'param', examples: ['list'] },
      { name: 'on_schema', example: 'schema', examples: ['list'] },
    ]);
  });

  it('reads a parameter-level map of Example Objects in document order', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          parameters: [
            {
              name: 'species',
              in: 'query' as const,
              schema: { type: 'string' },
              examples: {
                dog: { summary: 'A dog', value: 'dog' },
                shared: { $ref: '#/components/examples/Shared' },
                remote: { externalValue: 'https://example.com/cat.json' },
                blank: { summary: 'no inline value' },
                none: { value: null },
                cat: { value: 'cat' },
              },
            },
          ],
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(projected(services[0].operations[0].queryParams)).toMatchInlineSnapshot(`
      [
        {
          "example": "dog",
          "examples": [
            "dog",
            null,
            "cat",
          ],
          "name": "species",
        },
      ]
    `);
  });

  it('prefers the parameter-level map over the schema examples list', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          parameters: [
            {
              name: 'species',
              in: 'query' as const,
              schema: { type: 'string', examples: ['schema'] },
              examples: { one: { value: 'param' } },
            },
          ],
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(projected(services[0].operations[0].queryParams)).toEqual([
      { name: 'species', example: 'param', examples: ['param'] },
    ]);
  });

  it('falls through to the schema list when the map has no inline values', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          parameters: [
            {
              name: 'species',
              in: 'query' as const,
              schema: { type: 'string', examples: ['schema'] },
              examples: { shared: { $ref: '#/components/examples/Shared' } },
            },
          ],
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths);
    expect(projected(services[0].operations[0].queryParams)).toEqual([
      { name: 'species', example: 'schema', examples: ['schema'] },
    ]);
  });

  it('falls back to the referenced component schema examples', () => {
    const paths = {
      '/organizations': {
        get: {
          operationId: 'listOrganizations',
          parameters: [
            {
              name: 'order',
              in: 'query' as const,
              required: false,
              schema: { $ref: '#/components/schemas/PaginationOrder' },
            },
          ],
          responses: ok,
        },
      },
    };
    const componentSchemas = {
      PaginationOrder: {
        type: 'string',
        enum: ['desc', 'asc'],
        examples: ['desc', 'asc'],
      },
    };

    const { services } = extractOperations(paths, undefined, componentSchemas);
    const [order] = services[0].operations[0].queryParams;
    expect(order.example).toBe('desc');
    expect(order.examples).toEqual(['desc', 'asc']);
  });

  it('omits examples when neither the param nor its schema gives any', () => {
    const paths = {
      '/pets/{pet_id}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'pet_id', in: 'path' as const, required: true, schema: { type: 'string' } }],
          responses: ok,
        },
      },
    };

    const { services } = extractOperations(paths);
    const [petId] = services[0].operations[0].pathParams;
    expect(petId.example).toBeUndefined();
    expect(petId).not.toHaveProperty('examples');
  });
});

describe('extractOperations – per-level parameter example precedence (PR #198 review)', () => {
  const ok = { '200': { description: 'ok' } };
  const projected = (params: Array<{ name: string; example?: unknown; examples?: unknown[] }>) =>
    params.map(({ name, example, examples }) => ({ name, example, examples }));
  const listPets = (parameters: unknown[]) =>
    ({ '/pets': { get: { operationId: 'listPets', parameters, responses: ok } } }) as never;
  const query = (paths: never, ...rest: unknown[]) =>
    extractOperations(paths, ...(rest as [])).services[0].operations[0].queryParams;

  it('takes example from the parameter-level map before a schema-level example', () => {
    const params = query(
      listPets([
        {
          name: 'species',
          in: 'query',
          examples: { one: { value: 'param' } },
          schema: { type: 'string', example: 'schema' },
        },
      ]),
    );
    expect(projected(params)).toEqual([{ name: 'species', example: 'param', examples: ['param'] }]);
  });

  it('keeps an explicit null example at any level instead of falling through', () => {
    const params = query(
      listPets([
        { name: 'on_param', in: 'query', example: null, schema: { type: ['string', 'null'], examples: ['dog'] } },
        { name: 'on_schema', in: 'query', schema: { type: ['string', 'null'], example: null, examples: ['dog'] } },
      ]),
    );
    expect(projected(params)).toEqual([
      { name: 'on_param', example: null, examples: ['dog'] },
      { name: 'on_schema', example: null, examples: ['dog'] },
    ]);
  });

  it('keeps an explicit null on the referenced component over a later level', () => {
    const componentSchemas = { Species: { type: ['string', 'null'], example: null, examples: ['dog'] } };
    const params = query(
      listPets([{ name: 'species', in: 'query', schema: { $ref: '#/components/schemas/Species' } }]),
      undefined,
      componentSchemas,
    );
    expect(projected(params)).toEqual([{ name: 'species', example: null, examples: ['dog'] }]);
  });

  it('lets examples fall to a later level while example stays on an earlier one', () => {
    const params = query(
      listPets([
        { name: 'species', in: 'query', example: 'param', schema: { type: 'string', examples: ['s1', 's2'] } },
      ]),
    );
    expect(projected(params)).toEqual([{ name: 'species', example: 'param', examples: ['s1', 's2'] }]);
  });
});

describe('extractOperations – `$ref` entries in a parameter examples map (PR #198 review)', () => {
  const ok = { '200': { description: 'ok' } };
  const projected = (params: Array<{ name: string; example?: unknown; examples?: unknown[] }>) =>
    params.map(({ name, example, examples }) => ({ name, example, examples }));
  const withExamples = (examples: Record<string, unknown>, schema: Record<string, unknown> = { type: 'string' }) =>
    ({
      '/pets': {
        get: {
          operationId: 'listPets',
          parameters: [{ name: 'species', in: 'query', schema, examples }],
          responses: ok,
        },
      },
    }) as never;
  // `componentExamples` is the 8th parameter, after `documentTags` (#197).
  const query = (paths: never, componentExamples?: Record<string, Record<string, unknown>>) =>
    extractOperations(paths, undefined, undefined, undefined, undefined, undefined, undefined, componentExamples)
      .services[0].operations[0].queryParams;

  it('resolves a $ref entry against components.examples in document order', () => {
    const params = query(withExamples({ dog: { $ref: '#/components/examples/Dog' }, cat: { value: 'cat' } }), {
      Dog: { summary: 'A dog', value: 'dog' },
    });
    expect(projected(params)).toEqual([{ name: 'species', example: 'dog', examples: ['dog', 'cat'] }]);
  });

  it('reads a map made only of refs instead of falling through to the schema list', () => {
    const params = query(
      withExamples(
        { a: { $ref: '#/components/examples/Dog' }, b: { $ref: '#/components/examples/Cat' } },
        { type: 'string', examples: ['schema'] },
      ),
      { Dog: { value: 'dog' }, Cat: { value: 'cat' } },
    );
    expect(projected(params)).toEqual([{ name: 'species', example: 'dog', examples: ['dog', 'cat'] }]);
  });

  it('skips a dangling $ref with a warning and keeps the rest', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const params = query(
        withExamples({ missing: { $ref: '#/components/examples/Missing' }, cat: { value: 'cat' } }),
        {},
      );
      expect(projected(params)).toEqual([{ name: 'species', example: 'cat', examples: ['cat'] }]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/Unresolved example \$ref "#\/components\/examples\/Missing"/);
      expect(warn.mock.calls[0][0]).toMatch(/parameter "species" in listPets/);
    } finally {
      warn.mockRestore();
    }
  });

  it('falls through to the schema list when every ref dangles', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const params = query(
        withExamples({ missing: { $ref: '#/components/examples/Missing' } }, { type: 'string', examples: ['schema'] }),
      );
      expect(projected(params)).toEqual([{ name: 'species', example: 'schema', examples: ['schema'] }]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('follows a chain of refs, unescapes JSON Pointer tokens, and guards against cycles', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const params = query(
        withExamples({
          alias: { $ref: '#/components/examples/Alias' },
          escaped: { $ref: '#/components/examples/pets~1cat' },
          loop: { $ref: '#/components/examples/Loop' },
        }),
        {
          Alias: { $ref: '#/components/examples/Dog' },
          Dog: { value: 'dog' },
          'pets/cat': { value: 'cat' },
          Loop: { $ref: '#/components/examples/Loop' },
        },
      );
      expect(projected(params)).toEqual([{ name: 'species', example: 'dog', examples: ['dog', 'cat'] }]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/Circular example \$ref chain starting at "#\/components\/examples\/Loop"/);
    } finally {
      warn.mockRestore();
    }
  });

  it('skips a resolved entry that carries externalValue or no value', () => {
    const params = query(
      withExamples({
        remote: { $ref: '#/components/examples/Remote' },
        blank: { $ref: '#/components/examples/Blank' },
      }),
      { Remote: { externalValue: 'https://example.com/dog.json' }, Blank: { summary: 'no inline value' } },
    );
    expect(projected(params)).toEqual([{ name: 'species', example: undefined, examples: undefined }]);
  });
});

describe('extractOperations – request-body fields fall back to a referenced component (PR #198 review)', () => {
  it('takes example and examples from the component a body field $refs', () => {
    const paths = {
      '/pets': {
        post: {
          operationId: 'createPet',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    category: { $ref: '#/components/schemas/Category' },
                    direction: { $ref: '#/components/schemas/Direction' },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'created' } },
        },
      },
    };
    const componentSchemas = {
      Category: { type: 'string', enum: ['dog', 'cat'], examples: ['dog', 'cat'] },
      Direction: { type: 'string', enum: ['asc', 'desc'], example: 'asc' },
    };

    const { inlineModels } = extractOperations(paths, undefined, componentSchemas);
    const body = inlineModels.find((m) => m.name === 'CreatePetRequest');
    expect(body?.fields.map(({ name, example, examples }) => ({ name, example, examples }))).toEqual([
      { name: 'category', example: 'dog', examples: ['dog', 'cat'] },
      { name: 'direction', example: 'asc', examples: undefined },
    ]);
    expect(body?.fields[1]).not.toHaveProperty('examples');
  });
});

describe('extractOperations – Service.description from document tags (issue #192)', () => {
  const responses = { '200': { description: 'ok' } };
  type DocTags = Parameters<typeof extractOperations>[6];
  const withTags = (paths: Parameters<typeof extractOperations>[0], tags: DocTags) =>
    extractOperations(paths, undefined, undefined, undefined, undefined, undefined, tags).services;

  it('gives a service the description of the tag it was named after', () => {
    const paths = {
      '/pets': { get: { operationId: 'listPets', tags: ['Pets'], responses } },
    };
    const tags = [{ name: 'Pets', description: 'Pets live in a store and can be adopted.' }];

    expect(withTags(paths, tags)).toEqual([
      expect.objectContaining({ name: 'Pets', description: 'Pets live in a store and can be adopted.' }),
    ]);
  });

  it('gives every service split off a tag by path prefix that tag description', () => {
    const paths = {
      '/organizations': { get: { operationId: 'listOrganizations', tags: ['organizations'], responses } },
      '/organization_domains': {
        get: { operationId: 'listOrganizationDomains', tags: ['organizations'], responses },
      },
    };
    const tags = [{ name: 'organizations', description: 'Manage organizations.' }];

    const services = withTags(paths, tags);
    expect(Object.fromEntries(services.map((s) => [s.name, s.description]))).toEqual({
      Organizations: 'Manage organizations.',
      OrganizationDomains: 'Manage organizations.',
    });
  });

  it('prefers the tag a service is named after over one merged in by the split', () => {
    const paths = {
      '/organizations': { get: { operationId: 'listOrganizations', tags: ['organizations'], responses } },
      '/organization_domains': {
        get: { operationId: 'listOrganizationDomains', tags: ['organizations'], responses },
        post: { operationId: 'createOrganizationDomain', tags: ['organization-domains'], responses },
      },
    };
    const tags = [
      { name: 'organizations', description: 'Manage organizations.' },
      { name: 'organization-domains', description: 'Manage organization domains.' },
    ];

    const services = withTags(paths, tags);
    expect(Object.fromEntries(services.map((s) => [s.name, s.description]))).toEqual({
      Organizations: 'Manage organizations.',
      OrganizationDomains: 'Manage organization domains.',
    });
    // Both operations landed in the same service despite the differing tags.
    expect(services.find((s) => s.name === 'OrganizationDomains')!.operations).toHaveLength(2);
  });

  it('matches tags to services across casing and separator differences', () => {
    const paths = {
      '/user_management/users': {
        get: { operationId: 'listUsers', tags: ['User Management'], responses },
        post: { operationId: 'createUser', tags: ['user-management'], responses },
      },
    };
    const tags = [{ name: 'user_management', description: 'Manage users.' }];

    const services = withTags(paths, tags);
    expect(services).toHaveLength(1);
    expect(services[0]).toEqual(expect.objectContaining({ name: 'UserManagement', description: 'Manage users.' }));
    expect(services[0].operations).toHaveLength(2);
  });

  it('leaves the key unset when no document tag describes the service', () => {
    const paths = {
      '/pets': { get: { operationId: 'listPets', tags: ['Pets'], responses } },
      '/toys': { get: { operationId: 'listToys', responses } },
    };
    const tags = [{ name: 'Other', description: 'Unrelated.' }];

    const services = withTags(paths, tags);
    expect(services.map((s) => s.name).sort()).toEqual(['Pets', 'Toys']);
    for (const service of services) expect('description' in service).toBe(false);
  });

  it('describes a path-named service by the declared tag matching its name', () => {
    const paths = { '/toys': { get: { operationId: 'listToys', responses } } };
    const tags = [{ name: 'toys', description: 'Toys for pets.' }];

    expect(withTags(paths, tags)).toEqual([expect.objectContaining({ name: 'Toys', description: 'Toys for pets.' })]);
  });

  it('never borrows another tag description for a service whose own tag is declared', () => {
    // Reviewer scenario: the path-prefix split merges the api_keys operation
    // under /user_management into UserManagement. user-management is declared
    // without a description, so UserManagement must show nothing rather than
    // "API keys."; ApiKeys keeps its own description.
    const paths = {
      '/user_management/users': { get: { operationId: 'listUsers', tags: ['user-management'], responses } },
      '/user_management/api_keys': { get: { operationId: 'listUserApiKeys', tags: ['api_keys'], responses } },
      '/api_keys/{id}': { delete: { operationId: 'deleteApiKey', tags: ['api_keys'], responses } },
    };
    const tags = [{ name: 'user-management' }, { name: 'api_keys', description: 'API keys.' }];

    const services = withTags(paths, tags);
    const userManagement = services.find((s) => s.name === 'UserManagement')!;
    expect(userManagement.operations.map((o) => o.path).sort()).toEqual([
      '/user_management/api_keys',
      '/user_management/users',
    ]);
    expect('description' in userManagement).toBe(false);
    expect(services.find((s) => s.name === 'ApiKeys')).toEqual(expect.objectContaining({ description: 'API keys.' }));
  });

  it('inherits only for split-off services whose own name is not declared', () => {
    const paths = {
      '/organizations': { get: { operationId: 'listOrganizations', tags: ['organizations'], responses } },
      '/organization_domains': {
        get: { operationId: 'listOrganizationDomains', tags: ['organizations'], responses },
      },
      '/organization_memberships': {
        get: { operationId: 'listOrganizationMemberships', tags: ['organizations'], responses },
      },
    };
    const tags = [
      { name: 'organizations', description: 'Manage organizations.' },
      // Declared for the split-off OrganizationMemberships but undescribed:
      // that blocks inheritance instead of falling back to "Manage organizations."
      { name: 'organization-memberships' },
    ];

    const services = withTags(paths, tags);
    expect(Object.fromEntries(services.map((s) => [s.name, s.description]))).toEqual({
      Organizations: 'Manage organizations.',
      OrganizationDomains: 'Manage organizations.',
      OrganizationMemberships: undefined,
    });
    expect('description' in services.find((s) => s.name === 'OrganizationMemberships')!).toBe(false);
  });

  it('lets a later described duplicate tag fill in for an earlier undescribed one', () => {
    const paths = { '/pets': { get: { operationId: 'listPets', tags: ['pets'], responses } } };
    const tags = [{ name: 'pets' }, { name: 'Pets', description: 'Described later.' }];

    expect(withTags(paths, tags)[0].description).toBe('Described later.');
  });

  it('ignores blank descriptions, nameless entries, and absent document tags', () => {
    const paths = { '/pets': { get: { operationId: 'listPets', tags: ['Pets'], responses } } };

    const blank = [{ name: 'Pets', description: '   ' }, { description: 'nameless' }];
    expect('description' in withTags(paths, blank)[0]).toBe(false);
    expect('description' in withTags(paths, undefined)[0]).toBe(false);
    expect('description' in extractOperations(paths).services[0]).toBe(false);
  });

  it('uses the first document tag when several normalize to the same service', () => {
    const paths = { '/pets': { get: { operationId: 'listPets', tags: ['pets'], responses } } };
    const tags = [
      { name: 'pets', description: 'First.' },
      { name: 'Pets', description: 'Second.' },
    ];

    expect(withTags(paths, tags)[0].description).toBe('First.');
  });

  it('skips malformed document tag entries instead of throwing', () => {
    const paths = { '/pets': { get: { operationId: 'listPets', tags: ['Pets'], responses } } };
    const described = { name: 'Pets', description: 'Pets live in a store.' };

    // `tags` written as an object rather than a list matches nothing.
    const asObject = { Pets: described } as unknown as DocTags;
    expect('description' in withTags(paths, asObject)[0]).toBe(false);

    // Null entries, primitives, and non-string names are skipped; a well-formed
    // entry alongside them still applies.
    const mixed = [null, 7, { name: 42, description: 'numeric name' }, described] as unknown as DocTags;
    expect(withTags(paths, mixed)[0].description).toBe('Pets live in a store.');
  });
});

describe('operation summary', () => {
  const responses = { '204': { description: 'ok' } };

  it('keeps summary on its own and out of description when both are declared', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: 'List pets',
          description: 'Returns every pet in the store, newest first.',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op.summary).toBe('List pets');
    expect(op.description).toBe('Returns every pet in the store, newest first.');
  });

  it('keeps summary and leaves description undefined when only summary is declared', () => {
    const paths = {
      '/pets': {
        post: {
          operationId: 'createPet',
          summary: 'Create a pet',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op.summary).toBe('Create a pet');
    expect(op.description).toBeUndefined();
  });

  it('omits the summary key when only description is declared', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          description: 'Returns every pet in the store, newest first.',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op).not.toHaveProperty('summary');
    expect(op.description).toBe('Returns every pet in the store, newest first.');
  });

  it('omits the summary key and leaves description undefined when neither is declared', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op).not.toHaveProperty('summary');
    expect(op.description).toBeUndefined();
  });

  it('omits the summary key when the declared summary is an empty string', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: '',
          description: 'Returns every pet in the store, newest first.',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op).not.toHaveProperty('summary');
    expect(op.description).toBe('Returns every pet in the store, newest first.');
  });
});

describe('operation summary and description with empty or whitespace-only text', () => {
  const responses = { '204': { description: 'ok' } };

  it('treats an empty description as absent so description is undefined', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: 'List pets',
          description: '',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op.summary).toBe('List pets');
    expect(op.description).toBeUndefined();
  });

  it('treats a whitespace-only description as absent so description is undefined', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: 'List pets',
          description: '  \n\t',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op.summary).toBe('List pets');
    expect(op.description).toBeUndefined();
  });

  it('omits a whitespace-only summary from both summary and description', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: '  ',
          description: 'Lists pets.',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op).not.toHaveProperty('summary');
    expect(op.description).toBe('Lists pets.');
  });

  it('leaves description undefined and omits summary when both are whitespace-only', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: ' ',
          description: '\n',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op).not.toHaveProperty('summary');
    expect(op.description).toBeUndefined();
  });

  it('keeps surrounding whitespace on text that has content', () => {
    const paths = {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: 'List pets',
          description: 'Lists pets.\n',
          responses,
        },
      },
    };

    const op = extractOperations(paths).services[0].operations[0];
    expect(op.summary).toBe('List pets');
    expect(op.description).toBe('Lists pets.\n');
  });
});

describe('#470', () => {
  const responses = { '200': { description: 'OK' } };

  it('keeps the summary out of description, on an operation and a webhook alike (the issue’s repro)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-470-'));
    try {
      const file = join(dir, 'repro.json');
      const doc = {
        openapi: '3.1.0',
        info: { title: 'Pets', version: '1' },
        paths: {
          '/pets': {
            get: {
              operationId: 'listPets',
              summary: 'List pets',
              description: 'Returns every pet in the store, newest first.',
              responses,
            },
            post: { operationId: 'createPet', summary: 'Create a pet', responses },
          },
          '/pets/{petId}': {
            get: {
              operationId: 'getPet',
              description: 'Returns one pet.',
              parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
              responses,
            },
          },
        },
        // The same three shapes, as webhooks.
        webhooks: {
          petAdopted: { post: { summary: 'Pet adopted', description: 'Sent when a pet is adopted.', responses } },
          petReturned: { post: { summary: 'Pet returned', responses } },
          petLost: { post: { description: 'Sent when a pet is lost.', responses } },
        },
      };
      await writeFile(file, JSON.stringify(doc));
      const spec = await parseSpec(file);

      const operations = spec.services.flatMap((service) => service.operations);
      expect(operations.map(({ name, summary, description }) => ({ name, summary, description }))).toEqual([
        { name: 'listPets', summary: 'List pets', description: 'Returns every pet in the store, newest first.' },
        { name: 'createPet', summary: 'Create a pet', description: undefined },
        { name: 'getPet', summary: undefined, description: 'Returns one pet.' },
      ]);
      expect(spec.webhooks!.map(({ name, summary, description }) => ({ name, summary, description }))).toEqual([
        { name: 'petAdopted', summary: 'Pet adopted', description: 'Sent when a pet is adopted.' },
        { name: 'petReturned', summary: 'Pet returned', description: undefined },
        { name: 'petLost', summary: undefined, description: 'Sent when a pet is lost.' },
      ]);
      // An operation keeps the `description` key it has always had; a webhook
      // omits it, as it omits `summary`.
      expect(operations[1]).toHaveProperty('description', undefined);
      expect(spec.webhooks![1]).not.toHaveProperty('description');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('fallback operation names stay unique within a service (issue #208)', () => {
  const ok = { responses: { '204': { description: 'ok' } } };
  const withParam = (name: string) => ({
    parameters: [{ name, in: 'path' as const, required: true, schema: { type: 'string' } }],
    ...ok,
  });
  /** `METHOD /path` → operation name, across every service. */
  const names = (paths: Parameters<typeof extractOperations>[0]) =>
    Object.fromEntries(
      extractOperations(paths).services.flatMap((s) =>
        s.operations.map((o) => [`${o.httpMethod.toUpperCase()} ${o.path}`, o.name]),
      ),
    );

  it('names the issue repro without repeating a word, using the path parameter that tells the paths apart', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        names({
          '/v1/notes': { get: ok },
          '/v1/{teamId}/notes': { get: withParam('teamId') },
          '/v1/notes/all': { delete: ok },
          '/v1/{teamId}/notes/all': { delete: withParam('teamId') },
        }),
      ).toEqual({
        // All four sit in one `Notes` service under the `/v1` root (#224), so
        // the service word is not echoed, and the parameter does the rest.
        'GET /v1/notes': 'list',
        'GET /v1/{teamId}/notes': 'listByTeamId',
        'DELETE /v1/notes/all': 'deleteAll',
        'DELETE /v1/{teamId}/notes/all': 'deleteAllByTeamId',
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('never echoes the API root or the service segment into a qualifier', () => {
    // Review examples on #224: `DELETE /api/v1/notes/all` must not become
    // `deleteAllV1Notes`, and the deeper context of `/api/stats/stats/stores`
    // must not repeat the `Stats` its service was named from.
    expect(
      names({
        '/api/v1/notes/all': { delete: ok },
        '/api/v1/{teamId}/notes/all': { delete: withParam('teamId') },
      }),
    ).toEqual({
      'DELETE /api/v1/notes/all': 'deleteAll',
      'DELETE /api/v1/{teamId}/notes/all': 'deleteAllByTeamId',
    });
    const { services } = extractOperations({ '/api/stores': { get: ok }, '/api/stats/stats/stores': { get: ok } });
    expect(services.map((s) => [s.name, s.operations.map((o) => o.name)])).toEqual([
      ['Stores', ['list']],
      ['Stats', ['listStores']],
    ]);
  });

  it('qualifies each HTTP method separately, so sibling methods get parallel names', () => {
    expect(
      names({
        '/v1/notes': { get: ok, post: ok },
        '/v1/{teamId}/notes': { get: withParam('teamId'), post: withParam('teamId') },
      }),
    ).toEqual({
      'GET /v1/notes': 'list',
      'POST /v1/notes': 'create',
      'GET /v1/{teamId}/notes': 'listByTeamId',
      'POST /v1/{teamId}/notes': 'createByTeamId',
    });
  });

  it('appends one By<Param> per parameter, in path order, when the deeper path context tells nothing apart', () => {
    expect(
      names({
        '/orgs/teams/members': { get: ok },
        '/orgs/{orgId}/teams/members': { get: withParam('orgId') },
        '/orgs/{orgId}/teams/{teamId}/members': { get: withParam('orgId') },
      }),
    ).toEqual({
      // `teams` sits between the service and the resource of all three paths,
      // as `Teams` or, after `{teamId}`, as the singular `Team` (#268): one
      // noun, which tells none of them apart and is not added (#288). The
      // parameters are what differ, one `By<Param>` each in path order.
      'GET /orgs/teams/members': 'listMembers',
      'GET /orgs/{orgId}/teams/members': 'listMembersByOrgId',
      'GET /orgs/{orgId}/teams/{teamId}/members': 'listMembersByOrgIdByTeamId',
    });
  });

  it('does not repeat a deeper path context the name already ends with', () => {
    expect(
      names({
        '/orgs/notes/{id}/notes': { get: withParam('id') },
        '/orgs/{x}/notes/{id}/notes': { get: withParam('x') },
      }),
    ).toEqual({
      // Both paths carry `{id}`, so only `{x}` qualifies (#250).
      'GET /orgs/notes/{id}/notes': 'listNotes',
      'GET /orgs/{x}/notes/{id}/notes': 'listNotesByX',
    });
  });

  it('collapses a word the deeper path context repeats, in a row or against the end of the name', () => {
    expect(
      names({
        '/org/teams': { get: ok },
        '/org/analytics/analytics/teams': { get: ok },
        '/org/companies': { get: ok },
        '/org/analytics/analytics/analytics/companies': { get: ok },
        '/org/users': { get: ok },
        '/org/users/analytics/users': { get: ok },
      }),
    ).toEqual({
      'GET /org/teams': 'listTeams',
      'GET /org/analytics/analytics/teams': 'listTeamsAnalytics',
      'GET /org/companies': 'listCompanies',
      'GET /org/analytics/analytics/analytics/companies': 'listCompaniesAnalytics',
      'GET /org/users': 'listUsers',
      'GET /org/users/analytics/users': 'listUsersAnalytics',
    });
  });

  it("tells a three-way collision apart by each path's own parameters", () => {
    expect(
      names({
        '/v1/notes': { get: ok },
        '/v1/{teamId}/notes': { get: withParam('teamId') },
        '/v1/{orgId}/notes': { get: withParam('orgId') },
      }),
    ).toEqual({
      'GET /v1/notes': 'list',
      'GET /v1/{teamId}/notes': 'listByTeamId',
      'GET /v1/{orgId}/notes': 'listByOrgId',
    });
  });

  it('falls back to a silent numeric suffix when the paths flatten to the same words, whatever the document order', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const expected = {
        'GET /v1/{userId}/notes': 'list',
        'GET /v1/{user_id}/notes': 'list2',
      };
      expect(
        names({
          '/v1/{userId}/notes': { get: withParam('userId') },
          '/v1/{user_id}/notes': { get: withParam('user_id') },
        }),
      ).toEqual(expected);
      expect(
        names({
          '/v1/{user_id}/notes': { get: withParam('user_id') },
          '/v1/{userId}/notes': { get: withParam('userId') },
        }),
      ).toEqual(expected);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('allocates suffixes in name order when two groups reach the same suffixed name, whatever the document order', () => {
    // Twelve spellings that all flatten to `listNotes`, whose suffixes run up to
    // `listNotes12`; two that flatten to `listNotes1`, which ends in a digit, so
    // the second takes `listNotes1No2` rather than `listNotes12` (#289); and two
    // that flatten to `listNotes1No`, whose first suffix is that same
    // `listNotes1No2`. The `listNotes1` group is served first by name, so the
    // second `listNotes1No` path gets `listNotes1No3` however the document is
    // ordered.
    const twelve = [
      '/x/notes',
      '/x/Notes',
      '/x/NOTES',
      '/x/notes_',
      '/x/notes-',
      '/x/notes.',
      '/x/_notes',
      '/x/-notes',
      '/x/.notes',
      '/x/notes__',
      '/x/notes--',
      '/x/notes..',
    ];
    const two = ['/x/notes1', '/x/notes_1'];
    const twoMore = ['/x/notes1No', '/x/notes1_no'];
    const entries = (paths: string[]) => paths.map((path) => [path, { get: ok }] as const);
    const orders = [
      [...entries(twelve), ...entries(two), ...entries(twoMore)],
      [...entries(twoMore), ...entries(two), ...entries(twelve)],
      [...entries(twelve), ...entries(two), ...entries(twoMore)].reverse(),
    ];

    const results = orders.map((order) => names(Object.fromEntries(order)));
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    expect(new Set(Object.values(results[0])).size).toBe(16);
    expect(results[0]['GET /x/-notes']).toBe('listNotes');
    expect(Object.values(results[0])).toContain('listNotes12');
    expect(results[0]['GET /x/notes1']).toBe('listNotes1');
    expect(results[0]['GET /x/notes_1']).toBe('listNotes1No2');
    expect(results[0]['GET /x/notes1No']).toBe('listNotes1No');
    expect(results[0]['GET /x/notes1_no']).toBe('listNotes1No3');
  });

  it('keeps same-path PUT and PATCH on one name while a third path gets the suffix', () => {
    expect(
      names({
        '/things/{userId}': { put: withParam('userId'), patch: withParam('userId') },
        '/things/{user_id}': { put: withParam('user_id') },
      }),
    ).toEqual({
      'PUT /things/{userId}': 'update',
      'PATCH /things/{userId}': 'update',
      'PUT /things/{user_id}': 'update2',
    });
  });

  it('skips a numeric suffix another operation already uses', () => {
    expect(
      names({
        '/x/{userId}/notes': { get: withParam('userId') },
        '/x/{user_id}/notes': { get: withParam('user_id') },
        '/x/other': { get: { operationId: 'listNotes2', ...ok } },
      }),
    ).toEqual({
      'GET /x/{userId}/notes': 'listNotes',
      'GET /x/{user_id}/notes': 'listNotes3',
      'GET /x/other': 'listNotes2',
    });
  });

  it('never renames an operationId-named operation; a colliding path-named one is qualified instead', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // The path-named operation comes first in the document and still yields.
      expect(
        names({
          '/x/{teamId}/notes': { get: withParam('teamId') },
          '/x/notes': { get: { operationId: 'listNotes', ...ok } },
        }),
      ).toEqual({
        'GET /x/{teamId}/notes': 'listNotesByTeamId',
        'GET /x/notes': 'listNotes',
      });
      // When the path-named operation has nothing of its own to add, it takes the suffix.
      expect(
        names({
          '/x/notes': { get: ok },
          '/x/{teamId}/notes': { get: { operationId: 'listNotes', ...withParam('teamId') } },
        }),
      ).toEqual({
        'GET /x/notes': 'listNotes2',
        'GET /x/{teamId}/notes': 'listNotes',
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('suffixes a reused operationId with a warning instead of appending path words to both', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        names({
          '/x/notes': { get: { operationId: 'listNotes', ...ok } },
          '/x/items': { get: { operationId: 'listNotes', ...ok } },
        }),
      ).toEqual({
        // `/x/items` sorts before `/x/notes`, so it keeps the name regardless of document order.
        'GET /x/notes': 'listNotes2',
        'GET /x/items': 'listNotes',
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(
        /^\[oagen\] Warning: Operations GET \/x\/items and GET \/x\/notes in service X/,
      );
      expect(warn.mock.calls[0][0]).toMatch(
        /both take the name "listNotes" from their operationId; the latter is renamed "listNotes2"/,
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('extractOperations – path-named services skip the API root (issue #209)', () => {
  type Paths = NonNullable<Parameters<typeof extractOperations>[0]>;
  const responses = { '200': { description: 'ok' } };
  const get = { get: { responses } };
  const getById = {
    get: { parameters: [{ name: 'id', in: 'path' as const, required: true, schema: { type: 'string' } }], responses },
  };

  /** `Service METHOD /path` for every operation, sorted. */
  function grouped(paths: Paths): string[] {
    return extractOperations(paths)
      .services.flatMap((s) => s.operations.map((op) => `${s.name} ${op.httpMethod.toUpperCase()} ${op.path}`))
      .sort();
  }

  /** `Service.operation METHOD /path` for every operation, sorted. */
  function layout(paths: Paths): string[] {
    return extractOperations(paths)
      .services.flatMap((s) =>
        s.operations.map((op) => `${s.name}.${op.name} ${op.httpMethod.toUpperCase()} ${op.path}`),
      )
      .sort();
  }

  it('names each service from the segment after a shared /api root (the issue repro)', () => {
    // The fallback operation name skips the root too, so /api/notes reads
    // exactly as /notes does without one: Notes.list, not Notes.listNotes.
    expect(layout({ '/api/notes': get, '/api/tags': get, '/api/users': get })).toEqual([
      'Notes.list GET /api/notes',
      'Tags.list GET /api/tags',
      'Users.list GET /api/users',
    ]);
  });

  it('skips a two-segment root such as /api/v1', () => {
    expect(grouped({ '/api/v1/notes': get, '/api/v1/notes/{id}': getById, '/api/v1/tags': get })).toEqual([
      'Notes GET /api/v1/notes',
      'Notes GET /api/v1/notes/{id}',
      'Tags GET /api/v1/tags',
    ]);
  });

  it.each(['api', 'API', 'rest', 'v1', 'v2beta1', '1.0', '2010-04-01'])('treats /%s as an API marker', (root) => {
    expect(grouped({ [`/${root}/notes`]: get, [`/${root}/tags`]: get })).toEqual([
      `Notes GET /${root}/notes`,
      `Tags GET /${root}/tags`,
    ]);
  });

  it('skips the shared prefix through its last marker', () => {
    expect(grouped({ '/wiki/rest/api/content': get, '/wiki/rest/api/space': get })).toEqual([
      'Content GET /wiki/rest/api/content',
      'Space GET /wiki/rest/api/space',
    ]);
  });

  it('keeps a shared prefix that carries no marker: it is the service, not noise', () => {
    expect(grouped({ '/user_management/users': get, '/user_management/invitations': get })).toEqual([
      'UserManagement GET /user_management/invitations',
      'UserManagement GET /user_management/users',
    ]);
  });

  it('keeps the module that follows the marker', () => {
    expect(grouped({ '/api/user_management/users': get, '/api/user_management/invitations': get })).toEqual([
      'UserManagement GET /api/user_management/invitations',
      'UserManagement GET /api/user_management/users',
    ]);
  });

  it('leaves a path that is the root itself under the root-named service', () => {
    expect(grouped({ '/api': get, '/api/notes': get, '/api/tags': get })).toEqual([
      'Api GET /api',
      'Notes GET /api/notes',
      'Tags GET /api/tags',
    ]);
  });

  it('leaves a path whose root is followed by a parameter under the root-named service', () => {
    expect(grouped({ '/api/{id}': getById, '/api/notes': get })).toEqual(['Api GET /api/{id}', 'Notes GET /api/notes']);
  });

  it('names the service from the first literal segment past a parameter that follows the root', () => {
    // A tenant or team parameter right after the root is a common shape;
    // /v1/notes and /v1/{teamId}/notes must meet in one Notes service, with
    // the parameter telling the two list operations apart.
    expect(layout({ '/v1/notes': get, '/v1/{teamId}/notes': get })).toEqual([
      'Notes.list GET /v1/notes',
      'Notes.listByTeamId GET /v1/{teamId}/notes',
    ]);
    expect(grouped({ '/api/{tenant}/notes': get, '/api/{tenant}/tags': get })).toEqual([
      'Notes GET /api/{tenant}/notes',
      'Tags GET /api/{tenant}/tags',
    ]);
  });

  it('qualifies parameter-only collisions by their parameters, under a root and without one alike', () => {
    // Fallback names are unique within every service (#208): the root-less
    // pair that once stayed a duplicate `listTeamsTeams` is told apart by its
    // parameter just as the rooted pair is.
    expect(layout({ '/users/teams': get, '/users/{id}/teams': get })).toEqual([
      'Users.listTeams GET /users/teams',
      'Users.listTeamsById GET /users/{id}/teams',
    ]);
    expect(layout({ '/v1/notes': get, '/v1/{teamId}/notes': get })).toEqual([
      'Notes.list GET /v1/notes',
      'Notes.listByTeamId GET /v1/{teamId}/notes',
    ]);
  });

  it('names a root-less document exactly as before, leading parameter or not', () => {
    // No API root means no new rule: a leading parameter still yields Default
    // and the fallback name still skips only the first segment, for untagged
    // and tagged operations alike.
    const tagged = { get: { tags: ['tenants'], responses } };
    expect(layout({ '/{tenant}/users': get })).toEqual(['Default.listUsers GET /{tenant}/users']);
    expect(layout({ '/{tenant}/users': tagged })).toEqual(['Tenants.listUsers GET /{tenant}/users']);
    // A path outside the root is root-less in the same way.
    expect(layout({ '/api/notes': get, '/api/tags': get, '/{tenant}/users': get })).toEqual([
      'Default.listUsers GET /{tenant}/users',
      'Notes.list GET /api/notes',
      'Tags.list GET /api/tags',
    ]);
  });

  it('keeps a marker-less path outside the root without switching the root off', () => {
    // A /health or /metrics next to an otherwise /api/… document is common.
    expect(grouped({ '/api/notes': get, '/api/tags': get, '/health': get, '/metrics': get })).toEqual([
      'Health GET /health',
      'Metrics GET /metrics',
      'Notes GET /api/notes',
      'Tags GET /api/tags',
    ]);
  });

  it('computes the root over untagged operations only', () => {
    // A tagged /health, or a tagged path under another root, never switches
    // the root off: only path-named services use it.
    const ops = { get: { tags: ['ops'], responses } };
    const legacy = { get: { tags: ['legacy'], responses } };
    expect(grouped({ '/api/notes': get, '/api/tags': get, '/health': ops, '/v2/legacy': legacy })).toEqual([
      'Legacy GET /v2/legacy',
      'Notes GET /api/notes',
      'Ops GET /health',
      'Tags GET /api/tags',
    ]);
  });

  it('has no root when the untagged rooted paths disagree on it, so API versions stay apart', () => {
    expect(grouped({ '/v1/users': get, '/v2/users': get })).toEqual(['V1 GET /v1/users', 'V2 GET /v2/users']);
    expect(grouped({ '/api/v1/users': get, '/api/v2/users': get })).toEqual([
      'V1 GET /api/v1/users',
      'V2 GET /api/v2/users',
    ]);
    expect(grouped({ '/api/v1/notes': get, '/v1/legacy': get })).toEqual([
      'Api GET /api/v1/notes',
      'V1 GET /v1/legacy',
    ]);
  });

  it('never echoes the root or the service segment into a fallback operation name', () => {
    const del = { delete: { responses } };
    const rooted: Paths = {
      '/api/v1/core/auth/permissions': get,
      '/api/v1/core/global/permissions': get,
      '/api/v1/admin/support/companies/{id}/document_types': get,
      '/api/v1/admin/billing/companies/{id}/document_types': get,
      '/api/v1/documents': get,
      '/api/v1/documents/{id}': del,
    };
    const bare = Object.fromEntries(Object.entries(rooted).map(([path, item]) => [path.replace('/api/v1', ''), item]));
    // Every name is exactly what the document produces without the root.
    expect(layout(rooted).map((line) => line.replace(' /api/v1/', ' /'))).toEqual(layout(bare));
    expect(layout(rooted)).toMatchInlineSnapshot(`
      [
        "Admin.listDocumentTypesBillingCompany GET /api/v1/admin/billing/companies/{id}/document_types",
        "Admin.listDocumentTypesSupportCompany GET /api/v1/admin/support/companies/{id}/document_types",
        "Core.listPermissionsAuth GET /api/v1/core/auth/permissions",
        "Core.listPermissionsGlobal GET /api/v1/core/global/permissions",
        "Documents.delete DELETE /api/v1/documents/{id}",
        "Documents.list GET /api/v1/documents",
      ]
    `);
    // A path with nothing literal after the root names its operation from the verb alone.
    expect(layout({ '/api/v1/{id}': del, '/api/v1/notes': get })).toEqual([
      'Api.delete DELETE /api/v1/{id}',
      'Notes.list GET /api/v1/notes',
    ]);
  });

  it('compares shared segments verbatim', () => {
    expect(grouped({ '/API/notes': get, '/api/tags': get })).toEqual(['Api GET /API/notes', 'Api GET /api/tags']);
  });

  it('does not consult path items that declare no operation', () => {
    expect(grouped({ '/health': {}, '/status': { parameters: [] }, '/api/notes': get, '/api/tags': get })).toEqual([
      'Notes GET /api/notes',
      'Tags GET /api/tags',
    ]);
  });

  it('names a single-path document from the segment after the root', () => {
    expect(grouped({ '/api/notes': get })).toEqual(['Notes GET /api/notes']);
    expect(grouped({ '/api': get })).toEqual(['Api GET /api']);
    expect(grouped({ '/{id}': getById })).toEqual(['Default GET /{id}']);
  });

  it('leaves tagged operations exactly as they were', () => {
    const tagged = { get: { tags: ['labels'], responses } };
    const alone = extractOperations({ '/api/tags': tagged }).services;
    const { services } = extractOperations({ '/api/notes': get, '/api/tags': tagged });
    expect(services.map((s) => s.name)).toEqual(['Notes', 'Labels']);
    expect(services[1]).toEqual(alone[0]);
  });

  it('still groups a tag by raw first segment when deciding whether to split it', () => {
    const tagged = { get: { tags: ['notes'], responses } };
    expect(grouped({ '/api/notes': tagged, '/api/note_templates': tagged })).toEqual([
      'Notes GET /api/note_templates',
      'Notes GET /api/notes',
    ]);
  });
});

describe('extractOperations – Operation.tags (issue #273)', () => {
  const responses = { '200': { description: 'ok' } };
  const operation = (op: Record<string, unknown>) =>
    extractOperations({ '/pets': { get: { operationId: 'listPets', responses, ...op } } }).services[0].operations[0];

  it('carries every tag in document order, as a webhook does', () => {
    expect(operation({ tags: ['Pets', 'Store'] }).tags).toEqual(['Pets', 'Store']);
  });

  it('drops entries that are not non-empty strings and keeps the rest', () => {
    expect(operation({ tags: ['Pets', '', 3, null, 'Store'] }).tags).toEqual(['Pets', 'Store']);
  });

  it('omits the key when the operation declares no usable tag', () => {
    expect(operation({})).not.toHaveProperty('tags');
    expect(operation({ tags: [] })).not.toHaveProperty('tags');
    expect(operation({ tags: ['', 3] })).not.toHaveProperty('tags');
    expect(operation({ tags: 'Pets' })).not.toHaveProperty('tags');
  });

  it('folds a repeated tag onto its first occurrence (MichaelDeBoey)', () => {
    expect(operation({ tags: ['Pets', 'Store', 'Pets', 'Store'] }).tags).toEqual(['Pets', 'Store']);
    expect(operation({ tags: ['Pets', 'Pets'] }).tags).toEqual(['Pets']);
  });

  it('names the service from the first usable tag, the same entry as tags[0] (MichaelDeBoey)', () => {
    const grouped = (op: Record<string, unknown>) =>
      extractOperations({ '/notes': { get: { operationId: 'listNotes', responses, ...op } } }).services;
    expect(grouped({ tags: ['', 'Labels'] }).map((s) => s.name)).toEqual(['Labels']);
    expect(grouped({ tags: ['', 'Labels'] })[0].operations[0].tags).toEqual(['Labels']);
    // A non-string first entry used to reach PascalCasing and throw.
    expect(grouped({ tags: [42, 'Labels'] }).map((s) => s.name)).toEqual(['Labels']);
    // No usable entry: path-named, as if untagged, with no `tags` key.
    expect(grouped({ tags: [''] }).map((s) => s.name)).toEqual(['Notes']);
    expect(grouped({ tags: [42] }).map((s) => s.name)).toEqual(['Notes']);
    expect(grouped({ tags: [42] })[0].operations[0]).not.toHaveProperty('tags');
  });

  it('treats an operation with no usable tag as untagged when finding the API root', () => {
    const item = (operationId: string, op: Record<string, unknown>) => ({ get: { operationId, responses, ...op } });
    const { services } = extractOperations({
      '/api/v1/notes': item('listNotes', { tags: [42] }),
      '/api/v1/labels': item('listLabels', { tags: [''] }),
    });
    expect(services.map((s) => s.name).sort()).toEqual(['Labels', 'Notes']);
  });
});

describe('extractOperations – a first tag with no name (issue #412)', () => {
  const responses = { '204': { description: 'No content' } };
  const layout = (paths: Parameters<typeof extractOperations>[0]) =>
    extractOperations(paths).services.map(({ name, operations }) => ({
      name,
      operations: operations.map((op) => `${op.name} ${JSON.stringify(op.tags)}`),
    }));
  const notes = (tags: string[]) => layout({ '/notes': { get: { operationId: 'listNotes', tags, responses } } });

  it('names the service from the first tag that has a name after PascalCasing, as an empty first tag does', () => {
    expect(notes(['', 'Notes'])).toEqual([{ name: 'Notes', operations: ['listNotes ["Notes"]'] }]);
    expect(notes([' ', 'Notes'])).toEqual([{ name: 'Notes', operations: ['listNotes ["Notes"]'] }]);
    expect(notes(['-', 'Notes'])).toEqual([{ name: 'Notes', operations: ['listNotes ["-","Notes"]'] }]);
  });

  it('drops a whitespace-only tag from Operation.tags, as it drops an empty one', () => {
    expect(notes(['Notes', '\t', 'Labels', ' \n '])).toEqual([
      { name: 'Notes', operations: ['listNotes ["Notes","Labels"]'] },
    ]);
    // Nothing left: path-named, as if untagged, with no `tags` key.
    expect(notes([' ', '\t'])).toEqual([{ name: 'Notes', operations: ['listNotes undefined'] }]);
    const { services } = extractOperations({ '/notes': { get: { operationId: 'listNotes', tags: [' '], responses } } });
    expect(services[0].operations[0]).not.toHaveProperty('tags');
  });

  it('keeps a tag with no name in Operation.tags without naming the service from it', () => {
    expect(notes(['-'])).toEqual([{ name: 'Notes', operations: ['listNotes ["-"]'] }]);
    expect(notes(['-', '#', 'multi-factor-auth'])).toEqual([
      { name: 'MultiFactorAuth', operations: ['listNotes ["-","#","multi-factor-auth"]'] },
    ]);
  });

  it('treats an operation whose tags name nothing as untagged when finding the API root', () => {
    expect(
      layout({
        '/api/v1/notes': { get: { operationId: 'listNotes', tags: ['-'], responses } },
        '/api/v1/labels': { get: { operationId: 'listLabels', tags: [' '], responses } },
      }),
    ).toEqual([
      { name: 'Notes', operations: ['listNotes ["-"]'] },
      { name: 'Labels', operations: ['listLabels undefined'] },
    ]);
  });
});

describe('extractOperations – an operationId that names nothing (issue #526)', () => {
  // `''` always counted as absent; the other three are only whitespace,
  // only punctuation and only an overload marker, which camel-case to nothing.
  const nameless = ['', ' ', '-', '[1]'];
  const responses = { '204': { description: 'No content' } };
  const teamId = { name: 'teamId', in: 'path' as const, required: true, schema: { type: 'string' } };

  /** The method name of every operation, under each `operationNaming`. */
  const methodNames = (services: Service[]) => {
    const spec = {
      name: 'Pets',
      version: '1',
      baseUrl: '',
      services,
      models: [],
      enums: [],
      sdk: defaultSdkBehavior(),
    };
    return {
      path: resolveOperations(spec, undefined, undefined, 'path').map((r) => r.methodName),
      operationId: resolveOperations(spec, undefined, undefined, 'operationId').map((r) => r.methodName),
    };
  };

  it('names the issue repro from its path under either operationNaming, in OAS 3.1 and 3.0', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-526-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        for (const operationId of nameless) {
          const file = join(dir, 'pets.json');
          const paths = { '/pets': { get: { operationId, responses } } };
          await writeFile(file, JSON.stringify({ openapi, info: { title: 'Pets', version: '1' }, paths }));
          const { services } = await parseSpec(file);
          const [operation] = services[0].operations;
          expect(operation.name).toBe('list');
          expect(operation).not.toHaveProperty('operationId');
          expect(methodNames(services)).toEqual({ path: ['list_pets'], operationId: ['list_pets'] });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('tells two such operations in one service apart by their paths, with no warning', () => {
    for (const operationId of nameless) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { services } = extractOperations({
          '/v1/notes': { get: { operationId, responses } },
          '/v1/{teamId}/notes': { get: { operationId, parameters: [teamId], responses } },
        });
        // Not `''` and, renamed with a warning, `2`: the operationId names neither.
        expect(services[0].operations.map((op) => op.name)).toEqual(['list', 'listByTeamId']);
        expect(methodNames(services)).toEqual({
          path: ['list_notes', 'list_v1_notes'],
          operationId: ['list_notes', 'list_v1_notes'],
        });
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    }
  });

  it('qualifies such an operation beside an operationId-named one, which keeps its name', () => {
    for (const operationId of nameless) {
      const { services } = extractOperations({
        '/api/notes': { get: { operationId, responses } },
        '/api/{teamId}/notes': { get: { operationId: 'list', parameters: [teamId], responses } },
      });
      expect(services[0].operations.map((op) => op.name)).toEqual(['listNotes', 'list']);
      expect(methodNames(services)).toEqual({
        path: ['list_notes', 'list_api_notes'],
        operationId: ['list_notes', 'list'],
      });
    }
  });

  it('reads the operation, its models included, exactly as one without an operationId', () => {
    const object = (properties: Record<string, SchemaObject>): SchemaObject => ({ type: 'object', properties });
    const json = (schema: SchemaObject) => ({ content: { 'application/json': { schema } } });
    const paths = (operationId?: string) => ({
      '/pets': {
        post: {
          ...(operationId === undefined ? {} : { operationId }),
          requestBody: json(object({ name: { type: 'string' } })),
          responses: {
            '201': { description: 'Created', ...json(object({ id: { type: 'string' }, owner: object({}) })) },
            '404': { description: 'Not found', ...json(object({ message: { type: 'string' } })) },
          },
        },
      },
    });

    const pathNamed = extractOperations(paths());
    // Named from the path, never `Request`, `Response` and `Error404`.
    expect(pathNamed.inlineModels.map((model) => model.name)).toEqual([
      'PetsPostResponse',
      'PetsPostResponseOwner',
      'PetsPostRequest',
      'PetsPostError404',
    ]);
    for (const operationId of nameless) expect(extractOperations(paths(operationId))).toEqual(pathNamed);
  });

  it('never hands it to operationIdTransform, which still names an operation whose operationId names something', () => {
    for (const operationId of nameless) {
      const seen: string[] = [];
      const transform = (id: string) => {
        seen.push(id);
        return id.split('_').pop()!;
      };
      const { services } = extractOperations(
        { '/pets': { get: { operationId, responses }, post: { operationId: 'PetsController_create[0]', responses } } },
        transform,
      );
      expect(seen).toEqual(['PetsController_create']);
      expect(services[0].operations.map((op) => [op.name, op.operationId])).toEqual([
        ['list', undefined],
        ['create', 'PetsController_create[0]'],
      ]);
      expect(methodNames(services)).toEqual({
        path: ['list_pets', 'create_pet'],
        operationId: ['list_pets', 'create'],
      });
    }
  });
});

describe('#565', () => {
  // `normalizeOperationIdForNaming` stripped one trailing overload marker, so
  // an id ending in two kept the first one's digit: `listPets[1][2]` named
  // `listPets1` and `[1][2]` named `1`, with a `1Response`. Now every marker
  // at the end goes, whitespace after each included, so `[1][2]` names
  // nothing exactly as `[1]` does (#526).
  const responses = {
    '200': {
      description: 'OK',
      content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } },
    },
  };

  /** The method name of every operation, under each `operationNaming`. */
  const methodNames = (services: Service[]) => {
    const spec = {
      name: 'Pets',
      version: '1',
      baseUrl: '',
      services,
      models: [],
      enums: [],
      sdk: defaultSdkBehavior(),
    };
    return {
      path: resolveOperations(spec, undefined, undefined, 'path').map((r) => r.methodName),
      operationId: resolveOperations(spec, undefined, undefined, 'operationId').map((r) => r.methodName),
    };
  };

  /** Only markers: bare, with whitespace between, after or before them, three of them, or behind punctuation only. */
  const markersOnly = ['[1][2]', '[1] [2]', '[1][2] ', '[0][1][2]', ' [1][2]', '-[1][2]'];
  /** Markers behind a name: two, two with whitespace between, trailing whitespace, three, a tab between. */
  const named = ['listPets[1][2]', 'listPets[2] [3]', 'listPets[1] [2] ', 'listPets[0][1][2]', 'listPets[1]\t[2]'];

  it('strips every trailing marker from the issue repro, in OAS 3.1 and 3.0', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-565-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        for (const [file, operationId, expected] of [
          ['marker.json', '[1]', { methodName: 'list_pets', models: ['PetsGetResponse'], name: 'list' }],
          ['markers.json', '[1][2]', { methodName: 'list_pets', models: ['PetsGetResponse'], name: 'list' }],
          [
            'named-marker.json',
            'listPets[1]',
            { methodName: 'list_pets', models: ['ListPetsResponse'], name: 'listPets' },
          ],
          [
            'named-markers.json',
            'listPets[1][2]',
            { methodName: 'list_pets', models: ['ListPetsResponse'], name: 'listPets' },
          ],
          [
            'spaced-markers.json',
            'listPets[2] [3]',
            { methodName: 'list_pets', models: ['ListPetsResponse'], name: 'listPets' },
          ],
        ] as const) {
          const specFile = join(dir, file);
          const paths = { '/pets': { get: { operationId, responses } } };
          await writeFile(specFile, JSON.stringify({ openapi, info: { title: 'Pets', version: '1' }, paths }));
          const spec = await parseSpec(specFile);
          // What the issue's script prints, under `operationNaming: 'operationId'`.
          const [{ methodName, operation }] = resolveOperations(spec, undefined, undefined, 'operationId');
          expect({ methodName, models: spec.models.map(({ name }) => name), name: operation.name }).toEqual(expected);
          // Kept verbatim when the id names something, absent when it names nothing — as for one marker.
          if (expected.name === 'list') expect(operation).not.toHaveProperty('operationId');
          else expect(operation.operationId).toBe(operationId);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads an operationId of nothing but markers exactly as one without an operationId', () => {
    const object = (properties: Record<string, SchemaObject>): SchemaObject => ({ type: 'object', properties });
    const json = (schema: SchemaObject) => ({ content: { 'application/json': { schema } } });
    const paths = (operationId?: string) => ({
      '/pets': {
        post: {
          ...(operationId === undefined ? {} : { operationId }),
          requestBody: json(object({ name: { type: 'string' } })),
          responses: {
            '201': { description: 'Created', ...json(object({ id: { type: 'string' }, owner: object({}) })) },
            '404': { description: 'Not found', ...json(object({ message: { type: 'string' } })) },
          },
        },
      },
    });

    const pathNamed = extractOperations(paths());
    // Named from the path: never `1Request`, `1Response` and `1Error404`.
    expect(pathNamed.inlineModels.map((model) => model.name)).toEqual([
      'PetsPostResponse',
      'PetsPostResponseOwner',
      'PetsPostRequest',
      'PetsPostError404',
    ]);
    for (const operationId of markersOnly) {
      const result = extractOperations(paths(operationId));
      expect(result).toEqual(pathNamed);
      expect(methodNames(result.services)).toEqual({ path: ['create_pet'], operationId: ['create_pet'] });
    }
  });

  it('tells two such operations in one service apart by their paths, with no warning', () => {
    const teamId = { name: 'teamId', in: 'path' as const, required: true, schema: { type: 'string' } };
    for (const operationId of markersOnly) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { services } = extractOperations({
          '/v1/notes': { get: { operationId, responses } },
          '/v1/{teamId}/notes': { get: { operationId, parameters: [teamId], responses } },
        });
        // Not `1` and, renamed with a warning as a reused id, `12`: the operationId names neither.
        expect(services[0].operations.map((op) => op.name)).toEqual(['list', 'listByTeamId']);
        expect(methodNames(services)).toEqual({
          path: ['list_notes', 'list_v1_notes'],
          operationId: ['list_notes', 'list_v1_notes'],
        });
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    }
  });

  it('derives one name from every spelling of the markers behind a name, keeping the id verbatim', () => {
    for (const operationId of named) {
      const { services, inlineModels } = extractOperations({ '/pets': { get: { operationId, responses } } });
      const [operation] = services[0].operations;
      expect(operation.name).toBe('listPets');
      expect(operation.operationId).toBe(operationId);
      expect(inlineModels.map((model) => model.name)).toEqual(['ListPetsResponse']);
      expect(methodNames(services)).toEqual({ path: ['list_pets'], operationId: ['list_pets'] });
    }
  });

  it('hands operationIdTransform the id with every marker stripped', () => {
    for (const operationId of [
      'PetsController_list[1][2]',
      'PetsController_list[2] [3]',
      'PetsController_list[1] [2] ',
    ]) {
      const seen: string[] = [];
      const transform = (id: string) => {
        seen.push(id);
        return id.split('_').pop()!;
      };
      const { services } = extractOperations({ '/pets': { get: { operationId, responses } } }, transform);
      expect(seen).toEqual(['PetsController_list']);
      expect(services[0].operations.map((op) => [op.name, op.operationId])).toEqual([['list', operationId]]);
    }
  });

  it('keeps a digit that is not a marker, and a marker that is not at the end', () => {
    for (const [operationId, name, model] of [
      ['oauth2[1][2]', 'oauth2', 'OAuth2Response'],
      ['getV2[1] [2]', 'getV2', 'GetV2Response'],
      ['top10[1][2]', 'top10', 'Top10Response'],
      // Only markers at the end are overload markers, as before.
      ['list[1]Pets', 'list1Pets', 'List1PetsResponse'],
    ] as const) {
      const { services, inlineModels } = extractOperations({ '/pets': { get: { operationId, responses } } });
      expect(services[0].operations[0].name).toBe(name);
      expect(inlineModels.map((m) => m.name)).toEqual([model]);
    }
  });

  it('strips nothing but a marker, the whitespace after it included, whatever precedes it', () => {
    for (const [operationId, normalized] of [
      // Whitespace before the first marker is not after any marker, so it stays.
      ['listPets [1]', 'listPets '],
      // A marker behind punctuation, not whitespace, is not at the end.
      ['listPets[1]-[2]', 'listPets[1]-'],
      // One or more ASCII digits between the brackets, nothing else.
      ['listPets[]', 'listPets[]'],
      ['listPets[1 ]', 'listPets[1 ]'],
      ['listPets[ 1]', 'listPets[ 1]'],
      ['listPets[1]]', 'listPets[1]]'],
      ['listPets[\u0661]', 'listPets[\u0661]'],
      // Any whitespace after a marker: a no-break space, a line separator, a BOM.
      ['listPets[1]\u00a0[2]', 'listPets'],
      ['listPets[1]\u2028[2]\ufeff', 'listPets'],
    ] as const) {
      const seen: string[] = [];
      const transform = (id: string) => {
        seen.push(id);
        return 'listPets';
      };
      extractOperations({ '/pets': { get: { operationId, responses } } }, transform);
      expect(seen).toEqual([normalized]);
    }
  });

  it('reads the markers of a long id once, from its end, however it ends', () => {
    // A regex of the repeated group retried the match from every marker of an
    // id ending in something else, quadratic in their number: sixteen thousand
    // before an `X` took half a second. The backward scan reads them once.
    const markers = '[1]'.repeat(20000);
    const started = performance.now();
    const named = operationIdModelBase(`${markers}X`);
    const nameless = operationIdModelBase(markers);
    const elapsed = performance.now() - started;
    // Markers before a letter are not at the end, so each is kept and read as
    // its digit, as `list[1]Pets` is `List1Pets`; markers alone strip to nothing.
    expect(named).toBe(`${'1'.repeat(20000)}X`);
    expect(nameless).toBe('');
    // The scan takes a few milliseconds; the regex took over a second. The
    // bound is loose so a loaded machine never trips it, and still a tenth of
    // what the quadratic reading cost.
    expect(elapsed).toBeLessThan(1000);

    // Through the parser: the one is kept verbatim, the other read as no operationId.
    const [kept] = extractOperations({ '/pets': { get: { operationId: `${markers}X`, responses } } }).services[0]
      .operations;
    expect(kept.operationId).toBe(`${markers}X`);
    expect(kept.name).toBe(`${'1'.repeat(20000)}X`);
    const stripped = extractOperations({ '/pets': { get: { operationId: markers, responses } } });
    expect(stripped).toEqual(extractOperations({ '/pets': { get: { responses } } }));
  });

  // Two ids that strip to one (`listPets[1]`, `listPets[1][2]`) took one name
  // and one model stem, but `resolveReusedOperationIds` grouped by the id as
  // written, so neither claimed the stem and both named their response
  // `ListPetsResponse`: the merge kept the larger definition for both. Now they
  // are one id reused, read exactly as `listPets` declared twice is.
  const object = (properties: Record<string, SchemaObject>) => ({
    content: { 'application/json': { schema: { type: 'object', properties } as SchemaObject } },
  });
  const pet = { '200': { description: 'OK', ...object({ id: { type: 'string' } }) } };
  const note = { '200': { description: 'OK', ...object({ title: { type: 'string' }, body: { type: 'string' } }) } };
  /** Pairs that strip to `listPets`, and `listPets` declared twice, which they are read as. */
  const pairs = [
    ['listPets[1]', 'listPets[1][2]'],
    ['listPets[1]', 'listPets[2]'],
    ['listPets[2] [3]', 'listPets[1] '],
    ['listPets', 'listPets'],
  ] as const;

  it('reads two ids that strip to one as a reused operationId, in OAS 3.1 and 3.0', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-565-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        for (const [pets, notes] of pairs) {
          const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
          try {
            const specFile = join(dir, `${openapi}-${pairs.findIndex(([a]) => a === pets)}.json`);
            const paths = {
              '/pets': { get: { operationId: pets, responses: pet } },
              '/notes': { get: { operationId: notes, responses: note } },
            };
            await writeFile(specFile, JSON.stringify({ openapi, info: { title: 'Pets', version: '1' }, paths }));
            const spec = await parseSpec(specFile);
            // In two services, both keep `listPets`; `/notes` sorts first and keeps
            // the stem, so `/pets` names its response from its path — each its own
            // fields, never one `ListPetsResponse` holding the larger shape for both.
            const operations = spec.services.flatMap((service) => service.operations);
            expect(operations.map((op) => [op.path, op.name, op.operationId, op.response])).toEqual([
              ['/pets', 'listPets', pets, { kind: 'model', name: 'PetsGetResponse' }],
              ['/notes', 'listPets', notes, { kind: 'model', name: 'ListPetsResponse' }],
            ]);
            expect(spec.models.map((model) => [model.name, model.fields.map((field) => field.name)])).toEqual([
              ['PetsGetResponse', ['id']],
              ['ListPetsResponse', ['title', 'body']],
            ]);
            expect(warn).not.toHaveBeenCalled();
          } finally {
            warn.mockRestore();
          }
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('names the models of the one renamed within a service after its new name, as for a reused operationId', () => {
    for (const [pets, all] of pairs) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { services, inlineModels } = extractOperations({
          '/pets': { get: { operationId: pets, responses: pet } },
          '/pets/all': { get: { operationId: all, responses: note } },
        });
        expect(services.map((service) => service.name)).toEqual(['Pets']);
        expect(services[0].operations.map((op) => [op.path, op.name, op.operationId, op.response])).toEqual([
          ['/pets', 'listPets', pets, { kind: 'model', name: 'ListPetsResponse' }],
          ['/pets/all', 'listPets2', all, { kind: 'model', name: 'ListPets2Response' }],
        ]);
        expect(inlineModels.map((model) => [model.name, model.fields.map((field) => field.name)])).toEqual([
          ['ListPetsResponse', ['id']],
          ['ListPets2Response', ['title', 'body']],
        ]);
        // The reused-id warning only: no second `ListPetsResponse` definition to merge.
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toMatch(
          /both take the name "listPets" from their operationId; the latter is renamed "listPets2"/,
        );
      } finally {
        warn.mockRestore();
      }
    }
  });
});

describe('#570', () => {
  // `inferOperationName` returned whatever `operationIdTransform` gave back,
  // so a transform that returned `''` (or `' '`) for an id named the operation
  // `''` with `Operation.operationId` still set: `resolveOperations` then gave
  // it the method name `''` under `operationNaming: 'operationId'`, its models
  // were still named from the id, and two such operations in one service had
  // the second renamed `2` with a warning. #547 kept the transform away from
  // an `operationId` that names nothing, but not from a real one the
  // transform maps to nothing. Now the transform's result is read as the
  // document's id is (`namesNothing`): one with no ASCII letter or digit once
  // its trailing overload markers are stripped — or no string at all — drops
  // the `operationId`, with one warning, and the operation is path-named.
  const responses = {
    '200': {
      description: 'OK',
      content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } },
    },
  };
  const petId = { name: 'petId', in: 'path' as const, required: true, schema: { type: 'string' } };
  const teamId = { name: 'teamId', in: 'path' as const, required: true, schema: { type: 'string' } };
  /** Results that name nothing: empty, only whitespace, only punctuation, only markers, markers amid whitespace. */
  const nothing = ['', ' ', '-', '[1]', '[1][2]', ' [1] '];
  /** The issue's transform: what follows the first `.`, else `fallback`. */
  const afterDot = (fallback: string) => (id: string) => id.split('.').at(1) ?? fallback;
  /** The warning the transform's result earns, as the parser words it. */
  const warning = (returned: string, operationId: string, operation: string) =>
    `[oagen] Warning: operationIdTransform returned ${returned}, which names nothing, for operationId ` +
    `"${operationId}" on ${operation}; naming the operation from its path`;

  /** The method name of every operation, under each `operationNaming`. */
  const methodNames = (services: Service[]) => {
    const spec = {
      name: 'Pets',
      version: '1',
      baseUrl: '',
      services,
      models: [],
      enums: [],
      sdk: defaultSdkBehavior(),
    };
    return {
      path: resolveOperations(spec, undefined, undefined, 'path').map((r) => r.methodName),
      operationId: resolveOperations(spec, undefined, undefined, 'operationId').map((r) => r.methodName),
    };
  };

  it('path-names the issue repro, in OAS 3.1 and 3.0, with one warning', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-570-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        const specFile = join(dir, `repro-${openapi.replaceAll('.', '-')}.json`);
        const paths = {
          '/pets': { get: { operationId: 'pets.list', responses } },
          '/pets/{petId}': { get: { operationId: 'getPet', parameters: [petId], responses } },
        };
        await writeFile(specFile, JSON.stringify({ openapi, info: { title: 'Pets', version: '1' }, paths }));
        for (const fallback of ['', ' ']) {
          const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
          try {
            const spec = await parseSpec(specFile, { operationIdTransform: afterDot(fallback) });
            // What the issue's script prints: `get`, never `''`, under either naming.
            const printed = (naming: 'path' | 'operationId') =>
              resolveOperations(spec, undefined, undefined, naming).map(
                ({ methodName, operation }) =>
                  `${operation.httpMethod.toUpperCase()} ${operation.path}: ${JSON.stringify(operation.name)} → ${JSON.stringify(methodName)}`,
              );
            expect(printed('path')).toEqual([
              'GET /pets: "list" → "list_pets"',
              'GET /pets/{petId}: "get" → "get_pet"',
            ]);
            expect(printed('operationId')).toEqual([
              'GET /pets: "list" → "list"',
              'GET /pets/{petId}: "get" → "get_pet"',
            ]);
            // The id the transform named is kept verbatim; the one it named nothing for is gone.
            const [list, get] = spec.services[0].operations;
            expect(list.operationId).toBe('pets.list');
            expect(get).not.toHaveProperty('operationId');
            // Models follow: from the id for `list`, from the path for `get`, never `GetPetResponse`.
            expect(spec.models.map((model) => model.name)).toEqual(['PetsListResponse', 'PetsByPetIdGetResponse']);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledWith(warning(JSON.stringify(fallback), 'getPet', 'GET /pets/{petId}'));
          } finally {
            warn.mockRestore();
          }
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads every result that names nothing, or is no string, as an absent operationId', () => {
    const paths = (operationId?: string) => ({
      '/pets/{petId}': {
        get: { ...(operationId === undefined ? {} : { operationId }), parameters: [petId], responses },
        post: {
          ...(operationId === undefined ? {} : { operationId: `${operationId}.two` }),
          parameters: [petId],
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {} } } } },
          responses,
        },
      },
    });
    // The operation as it reads without an operationId: `get` and `create`, models from the path.
    const pathNamed = extractOperations(paths());
    expect(pathNamed.services[0].operations.map((op) => op.name)).toEqual(['get', 'create']);
    expect(pathNamed.inlineModels.map((model) => model.name)).toEqual([
      'PetsByPetIdGetResponse',
      'PetsByPetIdPostResponse',
      'PetsByPetIdPostRequest',
    ]);
    // A transform written in JavaScript can return `undefined`; it names nothing too.
    for (const returned of [...nothing, undefined]) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = extractOperations(paths('getPet'), () => returned as string);
        expect(result).toEqual(pathNamed);
        expect(methodNames(result.services)).toEqual({
          path: ['get_pet', 'create_pet'],
          operationId: ['get_pet', 'create_pet'],
        });
        // One warning per operation, each naming the document's id, the operation and what came back.
        const shown = returned === undefined ? 'undefined' : JSON.stringify(returned);
        expect(warn.mock.calls.map(([message]) => message)).toEqual([
          warning(shown, 'getPet', 'GET /pets/{petId}'),
          warning(shown, 'getPet.two', 'POST /pets/{petId}'),
        ]);
      } finally {
        warn.mockRestore();
      }
    }
  });

  it('tells two such operations in one service apart by their paths, without the reused-id rename', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { services, inlineModels } = extractOperations(
        {
          '/v1/notes': { get: { operationId: 'listNotes', responses } },
          '/v1/{teamId}/notes': { get: { operationId: 'listTeamNotes', parameters: [teamId], responses } },
        },
        () => '',
      );
      // Not `''` and `2`: neither id names anything, so both are path-named and told apart as such.
      expect(services[0].operations.map((op) => [op.name, op.operationId])).toEqual([
        ['list', undefined],
        ['listByTeamId', undefined],
      ]);
      expect(inlineModels.map((model) => model.name)).toEqual(['V1NotesGetResponse', 'V1ByTeamIdNotesGetResponse']);
      expect(methodNames(services)).toEqual({
        path: ['list_notes', 'list_v1_notes'],
        operationId: ['list_notes', 'list_v1_notes'],
      });
      // The transform's warning for each; none about a reused `''`.
      expect(warn.mock.calls.map(([message]) => message)).toEqual([
        warning('""', 'listNotes', 'GET /v1/notes'),
        warning('""', 'listTeamNotes', 'GET /v1/{teamId}/notes'),
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('calls the transform once per operation, markers stripped, and keeps a result that names something as returned', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const seen: string[] = [];
      const transform = (id: string) => {
        seen.push(id);
        return afterDot('')(id);
      };
      const { services, inlineModels } = extractOperations(
        {
          '/pets': {
            get: { operationId: 'pets.list[1]', responses },
            post: { operationId: 'pets.create[0] [1]', responses },
          },
          '/pets/{petId}': { get: { operationId: 'getPet', parameters: [petId], responses } },
          // Named something with its own separators, kept as the transform returned it.
          '/pets/{petId}/adopt': { post: { operationId: 'pets.pets:adopt', parameters: [petId], responses } },
          // An operationId that names nothing is never handed to the transform, as before.
          '/owners': { get: { operationId: '-', responses } },
        },
        transform,
      );
      expect(seen).toEqual(['pets.list', 'pets.create', 'getPet', 'pets.pets:adopt']);
      expect(services.map((service) => service.operations.map((op) => [op.name, op.operationId]))).toEqual([
        [
          ['list', 'pets.list[1]'],
          ['create', 'pets.create[0] [1]'],
          ['get', undefined],
          ['pets:adopt', 'pets.pets:adopt'],
        ],
        [['list', undefined]],
      ]);
      expect(inlineModels.map((model) => model.name)).toEqual([
        'PetsListResponse',
        'PetsCreateResponse',
        'PetsByPetIdGetResponse',
        'PetsPetsAdoptResponse',
        'OwnersGetResponse',
      ]);
      expect(methodNames(services)).toEqual({
        path: ['list_pets', 'create_pet', 'get_pet', 'create_pet_adopt', 'list_owners'],
        operationId: ['list', 'create', 'get_pet', 'pets_adopt', 'list_owners'],
      });
      expect(warn.mock.calls.map(([message]) => message)).toEqual([warning('""', 'getPet', 'GET /pets/{petId}')]);
    } finally {
      warn.mockRestore();
    }
  });

  it('warns nothing without a transform, and nothing for a transform that names every id', () => {
    const paths = {
      '/pets': { get: { operationId: 'pets.list', responses } },
      '/pets/{petId}': { get: { operationId: 'getPet', parameters: [petId], responses } },
    };
    for (const transform of [undefined, (id: string) => id, (id: string) => id.toUpperCase()]) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { services } = extractOperations(paths, transform);
        expect(services[0].operations.map((op) => op.operationId)).toEqual(['pets.list', 'getPet']);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    }
  });
});

describe('#537', () => {
  // `headerOperationQualifier` returned the PascalCase operation name for an
  // operation with an `operationId` — the name after `operationIdTransform`
  // — so a response-header or parameter model that clashed with another
  // operation's was renamed by every change to the transform
  // (`PetsAnimalsListNotesXMeta` → `PetsListNotesXMeta`, a breaking
  // `model-removed` in `diffSpecs`), while the operation's bodies and the
  // copies a merge pass renames were qualified by the id's stem
  // (`operationIdModelBase`, #503) and kept their names. Now every model the
  // operation mints is qualified by that one stem, `AnimalListNotes` beside
  // `AnimalListNotesResponse`, whatever the transform returns.
  const str: SchemaObject = { type: 'string' };
  const obj = (properties: Record<string, SchemaObject>): SchemaObject => ({ type: 'object', properties });
  const id = { name: 'id', in: 'path' as const, required: true, schema: str };
  /** An operation with a `200` header `X-Meta`, a `deepObject` query `filter`, a header parameter `X-Trace` and an inline body. */
  const operation = (
    operationId: string | undefined,
    header: Record<string, SchemaObject>,
    param: Record<string, SchemaObject>,
    body: Record<string, SchemaObject>,
  ) => ({
    ...(operationId === undefined ? {} : { operationId }),
    tags: ['Pets'],
    parameters: [
      id,
      { name: 'filter', in: 'query' as const, style: 'deepObject', explode: true, schema: obj(param) },
      { name: 'X-Trace', in: 'header' as const, schema: obj(param) },
    ],
    responses: {
      '200': {
        description: 'ok',
        headers: { 'X-Meta': { schema: obj(header) } },
        content: { 'application/json': { schema: obj(body) } },
      },
    },
  });
  /** The issue's document: `GET /pets/{id}` and `GET /pets/{id}/notes`, each site clashing with the other's. */
  const document = (openapi: string, getPet: string | undefined, listNotes: string | undefined) => ({
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: {
      '/pets/{id}': { get: operation(getPet, { page: str }, { kind: str }, { name: str }) },
      '/pets/{id}/notes': { get: operation(listNotes, { cursor: str }, { text: str }, { text: str }) },
    },
  });
  /** What the issue's script prints for each operation, plus the header parameter. */
  const names = (spec: ApiSpec) =>
    spec.services
      .flatMap(({ operations }) => operations)
      .map(({ name, queryParams, headerParams, response, responseHeaders }) => ({
        name,
        filter: queryParams[0].type.kind === 'model' ? queryParams[0].type.name : queryParams[0].type.kind,
        trace: headerParams[0].type.kind === 'model' ? headerParams[0].type.name : headerParams[0].type.kind,
        header: responseHeaders?.[0].type.kind === 'model' ? responseHeaders[0].type.name : undefined,
        response: response.kind === 'model' ? response.name : response.kind,
      }));
  /** The transforms the issue compares: none, and one that drops the `Animals_` prefix. */
  const dropPrefix = (operationId: string) => (operationId.startsWith('Animals_') ? operationId.slice(8) : operationId);
  /** The names of the models a diff from `before` to `after` removes or adds. */
  const modelChanges = (before: ApiSpec, after: ApiSpec) =>
    diffSpecs(before, after)
      .changes.filter((change) => change.kind === 'model-removed' || change.kind === 'model-added')
      .map((change) => `${change.kind} ${change.name}`);

  const parse = async (
    dir: string,
    label: string,
    doc: Record<string, unknown>,
    operationIdTransform?: (operationId: string) => string,
  ) => {
    const specFile = join(dir, `${label}.json`);
    await writeFile(specFile, JSON.stringify(doc));
    return parseSpec(specFile, { operationIdTransform });
  };

  it('keeps the header and parameter models of the issue repro named whatever the transform returns, in OAS 3.1 and 3.0', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-537-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        const doc = document(openapi, 'Animals_GetPet', 'Animals_ListNotes');
        const label = openapi.replaceAll('.', '-');
        const plain = await parse(dir, `repro-${label}`, doc);
        const transformed = await parse(dir, `repro-${label}-transformed`, doc, dropPrefix);
        // `getPet`'s sites take the bare names; `listNotes`'s clash with them
        // and are qualified by the stem its body is named from —
        // `AnimalListNotes`, the id cleaned as `AnimalListNotesResponse` is —
        // never `AnimalsListNotes` (the untransformed name, before #537) or
        // `ListNotes` (the transformed one).
        const expected = (listNotes: string, getPet: string) => [
          {
            name: getPet,
            filter: 'PetsFilter',
            trace: 'PetsXTrace',
            header: 'PetsXMeta',
            response: 'AnimalGetPetResponse',
          },
          {
            name: listNotes,
            filter: 'PetsAnimalListNotesFilter',
            trace: 'PetsAnimalListNotesXTrace',
            header: 'PetsAnimalListNotesXMeta',
            response: 'AnimalListNotesResponse',
          },
        ];
        expect(names(plain), openapi).toEqual(expected('animalsListNotes', 'animalsGetPet'));
        expect(names(transformed), openapi).toEqual(expected('ListNotes', 'GetPet'));
        // The transform renames the operations and nothing else.
        const models = [
          'AnimalGetPetResponse',
          'AnimalListNotesResponse',
          'PetsXMeta',
          'PetsFilter',
          'PetsXTrace',
          'PetsAnimalListNotesXMeta',
          'PetsAnimalListNotesFilter',
          'PetsAnimalListNotesXTrace',
        ];
        expect(
          plain.models.map((model) => model.name),
          openapi,
        ).toEqual(models);
        expect(
          transformed.models.map((model) => model.name),
          openapi,
        ).toEqual(models);
        expect(modelChanges(plain, transformed), openapi).toEqual([]);
        expect(modelChanges(transformed, plain), openapi).toEqual([]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('spells the qualifier as the body stem is spelled: `notes.list` gives `PetsNoteListXMeta` beside `NoteListResponse`', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-537-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        const doc = document(openapi, 'pets.get', 'notes.list');
        // Before #537 the operation's name qualified the header
        // (`PetsNotesListXMeta`), one spelling beside the body's other.
        const expected = (listNotes: string, getPet: string) => [
          { name: getPet, filter: 'PetsFilter', trace: 'PetsXTrace', header: 'PetsXMeta', response: 'PetsGetResponse' },
          {
            name: listNotes,
            filter: 'PetsNoteListFilter',
            trace: 'PetsNoteListXTrace',
            header: 'PetsNoteListXMeta',
            response: 'NoteListResponse',
          },
        ];
        const label = openapi.replaceAll('.', '-');
        const plain = await parse(dir, `dotted-${label}`, doc);
        expect(names(plain), openapi).toEqual(expected('notesList', 'petsGet'));
        // A transform that keeps the id as written, and one that keeps what follows the dot.
        const kept = await parse(dir, `dotted-${label}-kept`, doc, (operationId) => operationId);
        expect(names(kept), openapi).toEqual(expected('notes.list', 'pets.get'));
        const afterDot = await parse(dir, `dotted-${label}-after-dot`, doc, (operationId) =>
          operationId.split('.').at(-1)!,
        );
        expect(names(afterDot), openapi).toEqual(expected('list', 'get'));
        expect(modelChanges(plain, kept), openapi).toEqual([]);
        expect(modelChanges(plain, afterDot), openapi).toEqual([]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('leaves a path-named operation qualified by its path stem, with or without a transform', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-537-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        const doc = document(openapi, undefined, undefined);
        const label = openapi.replaceAll('.', '-');
        const expected = [
          {
            name: 'get',
            filter: 'PetsFilter',
            trace: 'PetsXTrace',
            header: 'PetsXMeta',
            response: 'PetsByIdGetResponse',
          },
          {
            name: 'listNotes',
            filter: 'PetsByIdNotesGetFilter',
            trace: 'PetsByIdNotesGetXTrace',
            header: 'PetsByIdNotesGetXMeta',
            response: 'PetsByIdNotesGetResponse',
          },
        ];
        const transform = vi.fn(dropPrefix);
        const plain = await parse(dir, `path-named-${label}`, doc);
        const transformed = await parse(dir, `path-named-${label}-transformed`, doc, transform);
        expect(names(plain), openapi).toEqual(expected);
        expect(names(transformed), openapi).toEqual(expected);
        expect(transform).not.toHaveBeenCalled();
        expect(modelChanges(plain, transformed), openapi).toEqual([]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('qualifies the sites of one operation alike in extractOperations, under every transform', () => {
    // The deferred sites — the response header, the query object, the
    // header parameter — are all qualified by `AnimalListNotes`, so a
    // transform that renames the operation renames none of them, and one
    // that keeps the id as written gives the same names as none.
    const paths = document('3.1.0', 'Animals_GetPet', 'Animals_ListNotes').paths;
    const expected = [
      'AnimalGetPetResponse',
      'AnimalListNotesResponse',
      'PetsXMeta',
      'PetsFilter',
      'PetsXTrace',
      'PetsAnimalListNotesXMeta',
      'PetsAnimalListNotesFilter',
      'PetsAnimalListNotesXTrace',
    ];
    for (const transform of [
      undefined,
      dropPrefix,
      (operationId: string) => operationId,
      (operationId: string) => operationId.toLowerCase(),
    ]) {
      const { inlineModels } = extractOperations(paths, transform);
      expect(
        inlineModels.map((model) => model.name),
        String(transform),
      ).toEqual(expected);
    }
  });

  // Two distinct `operationId`s that `cleanSchemaName` makes alike —
  // `listNotes` and `listNotesByExternalId` (`ByExternalId` is a marker it
  // strips), `listNotesController` (`Controller` is stripped), `Notes_List`
  // and `Note_List` (the leading word is singularized) — share a stem, and
  // one stem qualified neither operation's models: the second one's fell to
  // `PetsXMeta200`, `PetsQueryFilter` and `PetsHeaderXTrace`, and which one
  // kept the qualified name followed document order. #537 qualified each
  // by its id PascalCased before the cleaning instead, while their bodies
  // still shared one name; since #627 the contest is settled before any
  // operation is built: the operation spelled as the stem (`listNotes`)
  // keeps it, and every other one is path-named throughout — its bodies,
  // header and parameter models all from its path. A stem that names
  // nothing (`ListItem` cleans to nothing) still qualifies no model: the
  // operation is qualified by its id PascalCased before the cleaning, which
  // no transform changes either.
  type Op = [path: string, operationId: string, word: string];
  /** A document of `GET` operations, each site shaped from the operation's own word, so every site clashes with every other's. */
  const stems = (openapi: string, ops: Op[]) => ({
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: Object.fromEntries(
      ops.map(([path, operationId, word]) => [
        path,
        { get: operation(operationId, { [word]: str }, { [`${word}Param`]: str }, { [`${word}Body`]: str }) },
      ]),
    ),
  });
  const getPet: Op = ['/pets/{id}', 'getPet', 'page'];
  const listNotes: Op = ['/pets/{id}/notes', 'listNotes', 'cursor'];
  const byExternalId: Op = ['/pets/{id}/notes/by-external-id', 'listNotesByExternalId', 'external'];
  /** What `names` prints for an operation whose sites all clash with `getPet`'s and are qualified by `qualifier`. */
  const qualified = (name: string, qualifier: string, response: string) => ({
    name,
    filter: `Pets${qualifier}Filter`,
    trace: `Pets${qualifier}XTrace`,
    header: `Pets${qualifier}XMeta`,
    response,
  });
  /** What `names` prints for `getPet`, read first, whose sites take the bare names. */
  const bareGetPet = {
    name: 'getPet',
    filter: 'PetsFilter',
    trace: 'PetsXTrace',
    header: 'PetsXMeta',
    response: 'GetPetResponse',
  };
  /** Every model change a diff from `before` to `after` reports, a reshaping under a kept name included. */
  const allModelChanges = (before: ApiSpec, after: ApiSpec) =>
    diffSpecs(before, after)
      .changes.filter(
        (change) =>
          change.kind === 'model-removed' || change.kind === 'model-added' || change.kind === 'model-modified',
      )
      .map((change) => `${change.kind} ${change.name}`);

  it('path-names an operation whose stem another id is spelled as: `listNotesByExternalId` beside `listNotes`', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-537-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        const label = openapi.replaceAll('.', '-');
        // Both ids clean to `ListNotes`; `listNotes` is spelled as the stem,
        // so it keeps the stem and the plain names, and `listNotesByExternalId`
        // is path-named throughout (#627): its body, header and parameter
        // models all from `PetsByIdNotesByExternalIdGet`.
        const expected = (byExternalIdName = 'listNotesByExternalId') => [
          bareGetPet,
          qualified('listNotes', 'ListNotes', 'ListNotesResponse'),
          qualified(byExternalIdName, 'ByIdNotesByExternalIdGet', 'PetsByIdNotesByExternalIdGetResponse'),
        ];
        const plain = await parse(dir, `held-${label}`, stems(openapi, [getPet, listNotes, byExternalId]));
        expect(names(plain), openapi).toEqual(expected());
        expect(
          plain.models.map((model) => model.name),
          openapi,
        ).toEqual([
          'GetPetResponse',
          'ListNotesResponse',
          'PetsByIdNotesByExternalIdGetResponse',
          'PetsXMeta',
          'PetsFilter',
          'PetsXTrace',
          'PetsListNotesXMeta',
          'PetsListNotesFilter',
          'PetsListNotesXTrace',
          'PetsByIdNotesByExternalIdGetXMeta',
          'PetsByIdNotesByExternalIdGetFilter',
          'PetsByIdNotesByExternalIdGetXTrace',
        ]);
        // A transform renames the operation and nothing else.
        const transformed = await parse(
          dir,
          `held-${label}-transformed`,
          stems(openapi, [getPet, listNotes, byExternalId]),
          (operationId) => (operationId === 'listNotesByExternalId' ? 'byExternalId' : operationId),
        );
        expect(names(transformed), openapi).toEqual(expected('byExternalId'));
        expect(allModelChanges(plain, transformed), openapi).toEqual([]);
        // The same qualifier for each operation in the other path order.
        const reversed = await parse(dir, `held-${label}-reversed`, stems(openapi, [getPet, byExternalId, listNotes]));
        expect(names(reversed), openapi).toEqual([expected()[0], expected()[2], expected()[1]]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('path-names `listNotesController` beside `listNotes` and both of `Notes_List` beside `Note_List`, and qualifies a stem that cleans to nothing by the id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-537-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        const label = openapi.replaceAll('.', '-');
        // `Controller` is a backend word the cleaning strips, so
        // `listNotesController` cleans to `ListNotes` too, and `listNotes`,
        // spelled as the stem, keeps it.
        const controller = await parse(
          dir,
          `controller-${label}`,
          stems(openapi, [getPet, listNotes, ['/pets/{id}/notes/controller', 'listNotesController', 'ctl']]),
        );
        expect(names(controller), openapi).toEqual([
          bareGetPet,
          qualified('listNotes', 'ListNotes', 'ListNotesResponse'),
          qualified('listNotesController', 'ByIdNotesControllerGet', 'PetsByIdNotesControllerGetResponse'),
        ]);
        // The leading word is singularized, so `Notes_List` and `Note_List`
        // both clean to `NoteList`; `Note_List` PascalCases to the stem as
        // written and keeps it, `Notes_List` was singularized and is
        // path-named.
        const singular = await parse(
          dir,
          `singular-${label}`,
          stems(openapi, [
            getPet,
            ['/pets/{id}/notes', 'Notes_List', 'cursor'],
            ['/pets/{id}/note', 'Note_List', 'one'],
          ]),
        );
        expect(names(singular), openapi).toEqual([
          bareGetPet,
          qualified('notesList', 'ByIdNotesGet', 'PetsByIdNotesGetResponse'),
          qualified('noteList', 'NoteList', 'NoteListResponse'),
        ]);
        // `ListItem` is a marker the cleaning strips whole, so the stem
        // names nothing and qualified nothing (`PetsXMeta200`); the id as
        // written does. (The body's name is the cleaning's, not this issue's.)
        const listItem = await parse(
          dir,
          `list-item-${label}`,
          stems(openapi, [getPet, ['/pets/{id}/items', 'ListItem', 'item']]),
        );
        expect(
          names(listItem).map(({ response: _response, ...rest }) => rest),
          openapi,
        ).toEqual([
          { name: 'getPet', filter: 'PetsFilter', trace: 'PetsXTrace', header: 'PetsXMeta' },
          { name: 'listItem', filter: 'PetsListItemFilter', trace: 'PetsListItemXTrace', header: 'PetsListItemXMeta' },
        ]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('adds models and renames none when an operation is added whose stem another holds as its id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-537-'));
    try {
      for (const openapi of ['3.1.0', '3.0.3']) {
        const label = openapi.replaceAll('.', '-');
        // `listNotes` is named from `ListNotes` alone and beside
        // `listNotesByExternalId` alike — its id is spelled as the stem —
        // so adding the latter adds its four path-named models and renames
        // nothing (#627).
        const before = await parse(dir, `added-${label}-before`, stems(openapi, [getPet, listNotes]));
        const after = await parse(dir, `added-${label}-after`, stems(openapi, [getPet, listNotes, byExternalId]));
        expect(names(before), openapi).toEqual([bareGetPet, qualified('listNotes', 'ListNotes', 'ListNotesResponse')]);
        expect(names(after).slice(0, 2), openapi).toEqual(names(before));
        expect(allModelChanges(before, after), openapi).toEqual([
          'model-added PetsByIdNotesByExternalIdGetResponse',
          'model-added PetsByIdNotesByExternalIdGetXMeta',
          'model-added PetsByIdNotesByExternalIdGetFilter',
          'model-added PetsByIdNotesByExternalIdGetXTrace',
        ]);
        // `listNotesByExternalId` holds `ListNotes` alone until `listNotes`
        // is added, then is path-named: its models keep its path's name —
        // `PetsByIdNotesByExternalIdGetXMeta`, never `PetsXMeta200` — and
        // `oagen diff` reports the four it held under the stem as modified,
        // the added operation's shapes now under them, beside its own four
        // added.
        const alone = await parse(dir, `added-${label}-alone`, stems(openapi, [getPet, byExternalId]));
        expect(names(alone), openapi).toEqual([
          bareGetPet,
          qualified('listNotesByExternalId', 'ListNotes', 'ListNotesResponse'),
        ]);
        expect(allModelChanges(alone, after), openapi).toEqual([
          'model-added PetsByIdNotesByExternalIdGetResponse',
          'model-added PetsByIdNotesByExternalIdGetXMeta',
          'model-added PetsByIdNotesByExternalIdGetFilter',
          'model-added PetsByIdNotesByExternalIdGetXTrace',
          'model-modified ListNotesResponse',
          'model-modified PetsListNotesXMeta',
          'model-modified PetsListNotesFilter',
          'model-modified PetsListNotesXTrace',
        ]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
