import { describe, it, expect } from 'vitest';
import { isPublicClient, toPublicClientSurface } from '../../src/ir/public-client.js';
import type { ApiSpec, Field, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

const PUBLIC = { extensions: { 'x-public-client': true } };

function op(httpMethod: HttpMethod, p: string, extra: Partial<Operation> = {}): Operation {
  return {
    name: '',
    httpMethod,
    path: p,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
    ...extra,
  };
}

function field(name: string): Field {
  return { name, type: { kind: 'primitive', type: 'string' }, required: false };
}

function model(name: string, fields: string[], extra: Partial<Model> = {}): Model {
  return { name, fields: fields.map(field), ...extra } as Model;
}

function ref(name: string): TypeRef {
  return { kind: 'model', name };
}

function svc(name: string, ops: Operation[]): Service {
  return { name, operations: ops };
}

/**
 * Sso owns a public operation and a confidential one. Auth owns one union-body
 * operation whose Code and Refresh variants are public and whose Password
 * variant is not. Admin owns nothing public. A webhook hands out Secret.
 */
const spec: ApiSpec = {
  name: 'TestApi',
  version: '1.0.0',
  baseUrl: 'https://api.test.com',
  services: [
    svc('Sso', [
      op('get', '/sso/jwks', { ...PUBLIC, response: ref('Jwks') }),
      op('get', '/sso/secret', { response: ref('Secret') }),
    ]),
    svc('Auth', [
      op('post', '/auth/token', {
        requestBody: {
          kind: 'union',
          variants: [ref('PasswordGrant'), ref('CodeGrant'), ref('RefreshGrant')],
          discriminator: {
            property: 'grant_type',
            mapping: { password: 'PasswordGrant', authorization_code: 'CodeGrant', refresh_token: 'RefreshGrant' },
          },
        },
        response: ref('Session'),
      }),
    ]),
    svc('Admin', [op('delete', '/admin/{id}', { response: ref('Secret') })]),
  ],
  webhooks: [],
  models: [
    model('Jwks', ['keys']),
    model('Secret', ['value']),
    model('Session', ['access_token', 'refresh_token']),
    model('PasswordGrant', ['grant_type', 'client_id', 'client_secret', 'email', 'password']),
    model('CodeGrant', ['grant_type', 'client_id', 'client_secret', 'code', 'code_verifier'], PUBLIC),
    model('RefreshGrant', ['grant_type', 'client_id', 'client_secret', 'refresh_token'], PUBLIC),
  ],
  enums: [],
  sdk: defaultSdkBehavior(),
};

const hints: Record<string, OperationHint> = {
  'GET /sso/jwks': { name: 'get_jwks' },
  'POST /auth/token': {
    inferFromClient: ['client_id', 'client_secret'],
    split: [
      {
        name: 'authenticate_with_password',
        targetVariant: 'PasswordGrant',
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: ['email', 'password'],
      },
      {
        name: 'authenticate_with_code',
        targetVariant: 'CodeGrant',
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: ['code', 'code_verifier', 'client_secret'],
        optionalParams: ['code_verifier', 'client_secret'],
      },
      {
        name: 'authenticate_with_refresh_token',
        targetVariant: 'RefreshGrant',
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: ['refresh_token'],
      },
    ],
  },
};

describe('isPublicClient', () => {
  it('is true only for a literal true', () => {
    expect(isPublicClient({ extensions: { 'x-public-client': true } })).toBe(true);
    expect(isPublicClient({ extensions: { 'x-public-client': 'true' } })).toBe(false);
    expect(isPublicClient({ extensions: {} })).toBe(false);
    expect(isPublicClient({})).toBe(false);
    expect(isPublicClient(undefined)).toBe(false);
  });
});

describe('toPublicClientSurface', () => {
  const surface = toPublicClientSurface(spec, hints, { omitFields: ['client_secret'] });

  it('keeps marked operations, drops unmarked ones and services left empty', () => {
    expect(surface.spec.services.map((s) => s.name)).toEqual(['Sso', 'Auth']);
    expect(surface.spec.services[0].operations.map((o) => o.path)).toEqual(['/sso/jwks']);
  });

  it('keeps a union-body operation with its public variants only', () => {
    const token = surface.spec.services[1].operations[0];
    expect(token.requestBody).toEqual({
      kind: 'union',
      variants: [ref('CodeGrant'), ref('RefreshGrant')],
      discriminator: {
        property: 'grant_type',
        mapping: { authorization_code: 'CodeGrant', refresh_token: 'RefreshGrant' },
      },
    });
  });

  it('narrows split hints to the kept variants and strips omitted fields from every hint level', () => {
    const hint = surface.operationHints?.['POST /auth/token'];
    expect(hint?.inferFromClient).toEqual(['client_id']);
    expect(hint?.split?.map((s) => s.name)).toEqual(['authenticate_with_code', 'authenticate_with_refresh_token']);
    expect(hint?.split?.[0]).toEqual({
      name: 'authenticate_with_code',
      targetVariant: 'CodeGrant',
      inferFromClient: ['client_id'],
      exposedParams: ['code', 'code_verifier'],
      optionalParams: ['code_verifier'],
    });
    expect(surface.operationHints?.['GET /sso/jwks']).toEqual({ name: 'get_jwks' });
  });

  it('strips omitted fields from the kept request-body models and leaves the others alone', () => {
    const byName = new Map(surface.spec.models.map((m) => [m.name, m]));
    expect(byName.get('CodeGrant')?.fields.map((f) => f.name)).toEqual([
      'grant_type',
      'client_id',
      'code',
      'code_verifier',
    ]);
    expect(byName.get('RefreshGrant')?.fields.map((f) => f.name)).toEqual(['grant_type', 'client_id', 'refresh_token']);
    expect(byName.get('PasswordGrant')?.fields.map((f) => f.name)).toContain('client_secret');
    expect(byName.get('CodeGrant')).not.toBe(spec.models[4]);
    expect(byName.get('Session')).toBe(spec.models[2]);
  });

  it('narrows the media-type entries with the body, keeping the primary entry shared by identity', () => {
    const union: TypeRef = { kind: 'union', variants: [ref('PasswordGrant'), ref('CodeGrant')] };
    const form: TypeRef = { kind: 'union', variants: [ref('PasswordGrant'), ref('CodeGrant')] };
    const withContents: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/token', {
            requestBody: union,
            requestBodyContents: [
              { contentType: 'application/json', type: union },
              { contentType: 'application/x-www-form-urlencoded', type: form },
            ],
          }),
        ]),
      ],
    };
    const token = toPublicClientSurface(withContents, undefined).spec.services[0].operations[0];
    const contents = token.requestBodyContents!;
    expect(contents[0].type).toBe(token.requestBody);
    expect(contents[1].type).toEqual({ kind: 'union', variants: [ref('CodeGrant')] });
    expect(contents[1].type).not.toBe(form);
  });

  it('drops webhooks and does not touch the input', () => {
    expect(surface.spec.webhooks).toBeUndefined();
    expect(spec.services).toHaveLength(3);
    expect(spec.models[4].fields.map((f) => f.name)).toContain('client_secret');
    expect(hints['POST /auth/token'].split).toHaveLength(3);
  });

  it('keeps every variant and wrapper of an operation that is itself marked', () => {
    const marked: ApiSpec = {
      ...spec,
      services: [svc('Auth', [{ ...spec.services[1].operations[0], ...PUBLIC }])],
    };
    const all = toPublicClientSurface(marked, hints);
    const token = all.spec.services[0].operations[0];
    expect(token.requestBody?.kind === 'union' && token.requestBody.variants).toHaveLength(3);
    expect(all.operationHints?.['POST /auth/token']?.split).toHaveLength(3);
    expect(all.operationHints?.['POST /auth/token']?.inferFromClient).toEqual(['client_id', 'client_secret']);
  });

  it('yields no services for a spec with nothing marked', () => {
    const none = toPublicClientSurface(
      { ...spec, models: spec.models.map((m) => ({ ...m, extensions: undefined })) },
      hints,
    );
    expect(none.spec.services.map((s) => s.name)).toEqual(['Sso']);
    expect(none.spec.services[0].operations.map((o) => o.path)).toEqual(['/sso/jwks']);
  });

  it('works without hints', () => {
    expect(toPublicClientSurface(spec, undefined).operationHints).toBeUndefined();
  });
});
