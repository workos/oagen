import { describe, it, expect } from 'vitest';
import { isPublicClient, toPublicClientSurface } from '../../src/ir/public-client.js';
import { collectReferencedNames } from '../../src/engine/generate-files.js';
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

describe('toPublicClientSurface: body shapes and omitted fields', () => {
  const omit = { omitFields: ['client_secret'] };
  const byName = (out: ApiSpec, name: string): Model => {
    const found = out.models.find((m) => m.name === name);
    if (!found) throw new Error(`no model ${name}`);
    return found;
  };
  const fieldNames = (out: ApiSpec, name: string): string[] => byName(out, name).fields.map((f) => f.name);

  it('keeps an operation whose body refers to a union component with a marked variant, and narrows the component', () => {
    const withComponent: ApiSpec = {
      ...spec,
      services: [svc('Auth', [op('post', '/auth/token', { requestBody: ref('Grant'), response: ref('Session') })])],
      models: [
        ...spec.models,
        model('Grant', [], {
          variants: [ref('PasswordGrant'), ref('CodeGrant')],
          compositionKind: 'oneOf',
          discriminator: {
            property: 'grant_type',
            mapping: { password: 'PasswordGrant', authorization_code: 'CodeGrant' },
          },
        }),
      ],
    };
    const out = toPublicClientSurface(withComponent, undefined);
    expect(out.spec.services.map((x) => x.name)).toEqual(['Auth']);
    expect(out.spec.services[0].operations[0].requestBody).toEqual(ref('Grant'));
    const grant = byName(out.spec, 'Grant');
    expect(grant.variants).toEqual([ref('CodeGrant')]);
    expect(grant.discriminator?.mapping).toEqual({ authorization_code: 'CodeGrant' });
    expect(byName(withComponent, 'Grant').variants).toHaveLength(2);
  });

  it('sees through a nullable wrapper and keeps it', () => {
    const body: TypeRef = {
      kind: 'nullable',
      inner: { kind: 'union', variants: [ref('PasswordGrant'), ref('CodeGrant')] },
    };
    const nullable: ApiSpec = {
      ...spec,
      services: [svc('Auth', [op('post', '/auth/token', { requestBody: body, response: ref('Session') })])],
    };
    const out = toPublicClientSurface(nullable, undefined);
    expect(out.spec.services[0].operations[0].requestBody).toEqual({
      kind: 'nullable',
      inner: { kind: 'union', variants: [ref('CodeGrant')] },
    });
  });

  it('strips an omitted field from every media type of a marked operation', () => {
    const json = ref('JsonLogin');
    const twoBodies: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/login', {
            ...PUBLIC,
            requestBody: json,
            requestBodyContents: [
              { contentType: 'application/json', type: json },
              { contentType: 'application/x-www-form-urlencoded', type: ref('FormLogin') },
            ],
            response: ref('Session'),
          }),
        ]),
      ],
      models: [
        ...spec.models,
        model('JsonLogin', ['client_id', 'client_secret']),
        model('FormLogin', ['client_id', 'client_secret']),
      ],
    };
    const out = toPublicClientSurface(twoBodies, undefined, omit);
    expect(fieldNames(out.spec, 'JsonLogin')).toEqual(['client_id']);
    expect(fieldNames(out.spec, 'FormLogin')).toEqual(['client_id']);
  });

  it('copies a request model a response also uses, and keeps the response field', () => {
    const user = ref('User');
    const shared: ApiSpec = {
      ...spec,
      services: [
        svc('Users', [
          op('post', '/users/me', {
            ...PUBLIC,
            requestBody: user,
            requestBodyContents: [{ contentType: 'application/json', type: user }],
            response: ref('User'),
          }),
        ]),
      ],
      models: [...spec.models, model('User', ['id', 'client_secret'])],
    };
    const out = toPublicClientSurface(shared, undefined, omit);
    expect(fieldNames(out.spec, 'User')).toEqual(['id', 'client_secret']);
    expect(fieldNames(out.spec, 'UserPublicClient')).toEqual(['id']);
    const kept = out.spec.services[0].operations[0];
    expect(kept.requestBody).toEqual(ref('UserPublicClient'));
    expect(kept.requestBodyContents?.[0].type).toBe(kept.requestBody);
    expect(kept.response).toEqual(ref('User'));
  });

  it('refuses to copy when the copy name is taken', () => {
    const user = ref('User');
    const taken: ApiSpec = {
      ...spec,
      services: [svc('Users', [op('post', '/users/me', { ...PUBLIC, requestBody: user, response: ref('User') })])],
      models: [...spec.models, model('User', ['id', 'client_secret']), model('UserPublicClient', ['x'])],
    };
    expect(() => toPublicClientSurface(taken, undefined, omit)).toThrow(/UserPublicClient/);
  });

  it('strips the field from a request-only base in place, and copies a base a response shares', () => {
    const credentials = model('Credentials', ['client_id', 'client_secret']);
    const codeGrant = model('CodeGrant', [], {
      bases: [ref('Credentials')],
      fields: [
        { ...field('client_id'), inheritedFrom: ref('Credentials') },
        { ...field('client_secret'), inheritedFrom: ref('Credentials') },
        field('code'),
      ],
    });
    const requestOnly: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/token', { ...PUBLIC, requestBody: ref('CodeGrant'), response: ref('Session') }),
        ]),
      ],
      models: [...spec.models.filter((m) => m.name !== 'CodeGrant'), credentials, codeGrant],
    };
    const out = toPublicClientSurface(requestOnly, undefined, omit);
    expect(fieldNames(out.spec, 'Credentials')).toEqual(['client_id']);
    expect(fieldNames(out.spec, 'CodeGrant')).toEqual(['client_id', 'code']);
    expect(byName(out.spec, 'CodeGrant').bases).toEqual([ref('Credentials')]);
    expect(out.spec.models.some((m) => m.name.endsWith('PublicClient'))).toBe(false);

    const sharedBase: ApiSpec = {
      ...requestOnly,
      services: [
        svc('Auth', [
          op('post', '/auth/token', { ...PUBLIC, requestBody: ref('CodeGrant'), response: ref('Account') }),
        ]),
      ],
      models: [...requestOnly.models, model('Account', ['id'], { bases: [ref('Credentials')] })],
    };
    const out2 = toPublicClientSurface(sharedBase, undefined, omit);
    expect(fieldNames(out2.spec, 'Credentials')).toEqual(['client_id', 'client_secret']);
    expect(fieldNames(out2.spec, 'CredentialsPublicClient')).toEqual(['client_id']);
    const grant = byName(out2.spec, 'CodeGrant');
    expect(grant.fields.map((f) => f.name)).toEqual(['client_id', 'code']);
    expect(grant.bases).toEqual([ref('CredentialsPublicClient')]);
    expect(grant.fields.find((f) => f.name === 'client_id')?.inheritedFrom).toEqual(ref('CredentialsPublicClient'));
    expect(byName(out2.spec, 'Account').bases).toEqual([ref('Credentials')]);
  });

  it('repoints a split hint at the copy of a variant a response shares', () => {
    const sharedVariant: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/token', {
            requestBody: { kind: 'union', variants: [ref('PasswordGrant'), ref('CodeGrant')] },
            response: ref('CodeGrant'),
          }),
        ]),
      ],
    };
    const out = toPublicClientSurface(sharedVariant, hints, omit);
    const kept = out.spec.services[0].operations[0];
    expect(kept.requestBody).toEqual({ kind: 'union', variants: [ref('CodeGrantPublicClient')] });
    expect(kept.response).toEqual(ref('CodeGrant'));
    expect(out.operationHints?.['POST /auth/token']?.split?.map((s) => s.targetVariant)).toEqual([
      'CodeGrantPublicClient',
    ]);
    expect(fieldNames(out.spec, 'CodeGrant')).toContain('client_secret');
    expect(fieldNames(out.spec, 'CodeGrantPublicClient')).not.toContain('client_secret');
  });

  it('drops omitted fields from defaults at both hint levels', () => {
    const withDefaults: Record<string, OperationHint> = {
      'POST /auth/token': {
        defaults: { client_secret: 'sk_live', grant_type: 'x' },
        split: [
          {
            name: 'authenticate_with_code',
            targetVariant: 'CodeGrant',
            defaults: { client_secret: 'sk_live', grant_type: 'authorization_code' },
          },
        ],
      },
    };
    const out = toPublicClientSurface(spec, withDefaults, omit);
    const hint = out.operationHints?.['POST /auth/token'];
    expect(hint?.defaults).toEqual({ grant_type: 'x' });
    expect(hint?.split?.[0].defaults).toEqual({ grant_type: 'authorization_code' });
  });

  it('is stable: narrowing the surface again changes nothing', () => {
    const once = toPublicClientSurface(spec, hints, omit);
    const twice = toPublicClientSurface(once.spec, once.operationHints, omit);
    expect(twice.spec).toEqual(once.spec);
    expect(twice.operationHints).toEqual(once.operationHints);
  });
});

describe('toPublicClientSurface: union components and media types', () => {
  const omit = { omitFields: ['client_secret'] };
  const grantComponent = (): Model =>
    model('Grant', [], {
      variants: [ref('PasswordGrant'), ref('CodeGrant')],
      compositionKind: 'oneOf',
      discriminator: {
        property: 'grant_type',
        mapping: { password: 'PasswordGrant', authorization_code: 'CodeGrant' },
      },
    });
  const find = (out: ApiSpec, name: string): Model => {
    const found = out.models.find((m) => m.name === name);
    if (!found) throw new Error(`no model ${name}`);
    return found;
  };

  it('copies a union component a response also uses, and keeps every variant for the response', () => {
    const body: TypeRef = { kind: 'nullable', inner: ref('Grant') };
    const shared: ApiSpec = {
      ...spec,
      services: [svc('Auth', [op('post', '/auth/token', { requestBody: body, response: ref('Grant') })])],
      models: [...spec.models, grantComponent()],
    };
    const out = toPublicClientSurface(shared, hints);
    const kept = out.spec.services[0].operations[0];
    expect(kept.requestBody).toEqual({ kind: 'nullable', inner: ref('GrantPublicClient') });
    expect(kept.response).toEqual(ref('Grant'));
    expect(find(out.spec, 'Grant').variants).toEqual([ref('PasswordGrant'), ref('CodeGrant')]);
    expect(find(out.spec, 'Grant').discriminator?.mapping).toEqual({
      password: 'PasswordGrant',
      authorization_code: 'CodeGrant',
    });
    const copy = find(out.spec, 'GrantPublicClient');
    expect(copy.variants).toEqual([ref('CodeGrant')]);
    expect(copy.discriminator?.mapping).toEqual({ authorization_code: 'CodeGrant' });
    // The copy follows its original in the list, and the split target still names the variant.
    const names = out.spec.models.map((m) => m.name);
    expect(names.indexOf('GrantPublicClient')).toBe(names.indexOf('Grant') + 1);
    expect(out.operationHints?.['POST /auth/token']?.split?.map((x) => x.targetVariant)).toEqual(['CodeGrant']);
  });

  it('refuses to copy a union component when the copy name is taken', () => {
    const taken: ApiSpec = {
      ...spec,
      services: [svc('Auth', [op('post', '/auth/token', { requestBody: ref('Grant'), response: ref('Grant') })])],
      models: [...spec.models, grantComponent(), model('GrantPublicClient', ['x'])],
    };
    expect(() => toPublicClientSurface(taken, undefined)).toThrow(/GrantPublicClient/);
  });

  it('narrows every media type: a component in one entry, an inline union in another', () => {
    const json = ref('Grant');
    const twoEntries: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/token', {
            requestBody: json,
            requestBodyContents: [
              { contentType: 'application/json', type: json },
              {
                contentType: 'application/x-www-form-urlencoded',
                type: { kind: 'union', variants: [ref('PasswordGrant'), ref('CodeGrant')] },
              },
            ],
            response: ref('Session'),
          }),
        ]),
      ],
      models: [...spec.models, grantComponent()],
    };
    const out = toPublicClientSurface(twoEntries, undefined);
    const kept = out.spec.services[0].operations[0];
    expect(kept.requestBody).toEqual(ref('Grant'));
    expect(kept.requestBodyContents?.[0].type).toBe(kept.requestBody);
    expect(kept.requestBodyContents?.[1].type).toEqual({ kind: 'union', variants: [ref('CodeGrant')] });
    expect(find(out.spec, 'Grant').variants).toEqual([ref('CodeGrant')]);
    const reachable = collectReferencedNames(out.spec.services, out.spec.models, { preserveAllDiscriminated: false });
    expect(reachable.models.has('CodeGrant')).toBe(true);
    expect(reachable.models.has('PasswordGrant')).toBe(false);
  });

  it('chains a copied component onto copied variants when a field is omitted', () => {
    const shared: ApiSpec = {
      ...spec,
      services: [svc('Auth', [op('post', '/auth/token', { requestBody: ref('Grant'), response: ref('Grant') })])],
      models: [...spec.models, grantComponent()],
    };
    const out = toPublicClientSurface(shared, hints, omit);
    expect(find(out.spec, 'GrantPublicClient').variants).toEqual([ref('CodeGrantPublicClient')]);
    expect(find(out.spec, 'GrantPublicClient').discriminator?.mapping).toEqual({
      authorization_code: 'CodeGrantPublicClient',
    });
    expect(find(out.spec, 'CodeGrantPublicClient').fields.map((f) => f.name)).not.toContain('client_secret');
    expect(find(out.spec, 'CodeGrant').fields.map((f) => f.name)).toContain('client_secret');
    expect(find(out.spec, 'Grant').variants).toEqual([ref('PasswordGrant'), ref('CodeGrant')]);
    expect(out.operationHints?.['POST /auth/token']?.split?.map((x) => x.targetVariant)).toEqual([
      'CodeGrantPublicClient',
    ]);
  });
});

describe('toPublicClientSurface: marks decide every variant, per media type', () => {
  const find = (out: ApiSpec, name: string): Model => {
    const found = out.models.find((m) => m.name === name);
    if (!found) throw new Error(`no model ${name}`);
    return found;
  };

  it('keeps exactly the marked object variants: no unmarked object, no bare string', () => {
    const mixed: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/token', {
            requestBody: {
              kind: 'union',
              variants: [ref('CodeGrant'), ref('PasswordGrant'), { kind: 'primitive', type: 'string' }],
            },
            response: ref('Session'),
          }),
        ]),
      ],
    };
    const out = toPublicClientSurface(mixed, undefined);
    expect(out.spec.services[0].operations[0].requestBody).toEqual({ kind: 'union', variants: [ref('CodeGrant')] });
  });

  it('narrows each media type by its own marks and keeps a wrapper for each', () => {
    const jsonGrant = model('JsonGrant', [], {
      variants: [ref('JsonPassword'), ref('JsonCode')],
      discriminator: { property: 'grant_type', mapping: { password: 'JsonPassword', authorization_code: 'JsonCode' } },
    });
    const formGrant = model('FormGrant', [], {
      variants: [ref('FormPassword'), ref('FormCode')],
      discriminator: { property: 'grant_type', mapping: { password: 'FormPassword', authorization_code: 'FormCode' } },
    });
    const json = ref('JsonGrant');
    const twoComponents: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/token', {
            requestBody: json,
            requestBodyContents: [
              { contentType: 'application/json', type: json },
              { contentType: 'application/x-www-form-urlencoded', type: ref('FormGrant') },
            ],
            response: ref('Session'),
          }),
        ]),
      ],
      models: [
        ...spec.models,
        jsonGrant,
        formGrant,
        model('JsonPassword', ['password']),
        model('JsonCode', ['code'], PUBLIC),
        model('FormPassword', ['password']),
        model('FormCode', ['code'], PUBLIC),
      ],
    };
    const twoHints: Record<string, OperationHint> = {
      'POST /auth/token': {
        split: [
          { name: 'with_json_password', targetVariant: 'JsonPassword' },
          { name: 'with_json_code', targetVariant: 'JsonCode' },
          { name: 'with_form_password', targetVariant: 'FormPassword' },
          { name: 'with_form_code', targetVariant: 'FormCode' },
        ],
      },
    };
    const out = toPublicClientSurface(twoComponents, twoHints);
    expect(find(out.spec, 'JsonGrant').variants).toEqual([ref('JsonCode')]);
    expect(find(out.spec, 'JsonGrant').discriminator?.mapping).toEqual({ authorization_code: 'JsonCode' });
    expect(find(out.spec, 'FormGrant').variants).toEqual([ref('FormCode')]);
    expect(find(out.spec, 'FormGrant').discriminator?.mapping).toEqual({ authorization_code: 'FormCode' });
    const kept = out.spec.services[0].operations[0];
    expect(kept.requestBodyContents?.map((c) => c.type)).toEqual([ref('JsonGrant'), ref('FormGrant')]);
    expect(out.operationHints?.['POST /auth/token']?.split?.map((x) => x.name)).toEqual([
      'with_json_code',
      'with_form_code',
    ]);
  });

  it('drops an alternate entry whose union keeps no variant, from both request format lists', () => {
    const json: TypeRef = { kind: 'union', variants: [ref('CodeGrant'), ref('PasswordGrant')] };
    const emptyAlternate: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/token', {
            requestBody: json,
            requestBodyContentType: 'application/json',
            requestBodyContentTypes: ['application/json', 'application/x-www-form-urlencoded'],
            requestBodyContents: [
              { contentType: 'application/json', type: json },
              {
                contentType: 'application/x-www-form-urlencoded',
                type: { kind: 'union', variants: [ref('PasswordGrant')] },
              },
            ],
            response: ref('Session'),
          }),
        ]),
      ],
    };
    const out = toPublicClientSurface(emptyAlternate, undefined);
    const kept = out.spec.services[0].operations[0];
    expect(kept.requestBodyContents?.map((c) => c.contentType)).toEqual(['application/json']);
    expect(kept.requestBodyContentTypes).toEqual(['application/json']);
    expect(kept.requestBodyContentType).toBe('application/json');
    expect(kept.requestBodyContents?.[0].type).toBe(kept.requestBody);
  });

  it('keeps both request format lists aligned when an alternate in the middle is dropped', () => {
    const json: TypeRef = { kind: 'union', variants: [ref('CodeGrant'), ref('PasswordGrant')] };
    const xml: TypeRef = { kind: 'union', variants: [ref('RefreshGrant'), ref('PasswordGrant')] };
    const middleDropped: ApiSpec = {
      ...spec,
      services: [
        svc('Auth', [
          op('post', '/auth/token', {
            requestBody: json,
            requestBodyContentType: 'application/json',
            requestBodyContentTypes: ['application/json', 'application/x-www-form-urlencoded', 'application/xml'],
            requestBodyContents: [
              { contentType: 'application/json', type: json },
              {
                contentType: 'application/x-www-form-urlencoded',
                type: { kind: 'union', variants: [ref('PasswordGrant')] },
              },
              { contentType: 'application/xml', type: xml },
            ],
            response: ref('Session'),
          }),
        ]),
      ],
    };
    const out = toPublicClientSurface(middleDropped, undefined);
    const kept = out.spec.services[0].operations[0];
    expect(kept.requestBodyContentTypes).toEqual(['application/json', 'application/xml']);
    expect(kept.requestBodyContents?.map((c) => c.contentType)).toEqual(['application/json', 'application/xml']);
    expect(kept.requestBodyContents?.map((c) => c.type)).toEqual([
      { kind: 'union', variants: [ref('CodeGrant')] },
      { kind: 'union', variants: [ref('RefreshGrant')] },
    ]);
    expect(kept.requestBodyContentType).toBe('application/json');
    expect(kept.requestBodyContents?.[0].type).toBe(kept.requestBody);
  });
});
