import { describe, expect, it } from 'vitest';
import {
  deriveMethodName,
  findResolvedMethodCollisions,
  isParameterSegment,
  pathSegments,
  readPath,
  resolveMountTarget,
  resolveOperations,
  snakeCaseOperationName,
} from '../../src/ir/operation-hints.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import type { ApiSpec, Service, Operation, HttpMethod } from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal Operation for testing. */
function op(httpMethod: HttpMethod, path: string, name = ''): Operation {
  return {
    name,
    httpMethod,
    path,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'void' } as any,
    errors: [],
    injectIdempotencyKey: false,
  };
}

/** Build a minimal Service. */
function svc(name: string, ops: Operation[]): Service {
  return { name, operations: ops };
}

/** Build a minimal ApiSpec. */
function spec(services: Service[]): ApiSpec {
  return {
    name: 'TestApi',
    version: '1.0.0',
    baseUrl: 'https://api.test.com',
    services,
    models: [],
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

// ---------------------------------------------------------------------------
// pathSegments — the one reading of a path template every name is built from
// ---------------------------------------------------------------------------

describe('pathSegments (issue #269)', () => {
  it('reads a custom method as the segment it is written on followed by the verb', () => {
    expect(pathSegments('/pets/{petId}:adopt')).toEqual(['pets', '{petId}', 'adopt']);
    expect(pathSegments('/pets:batchGet')).toEqual(['pets', 'batchGet']);
    expect(pathSegments('/v1/pets/{petId}/feed')).toEqual(['v1', 'pets', '{petId}', 'feed']);
  });

  it('keeps a colon inside a parameter, and drops empty segments', () => {
    expect(pathSegments('/{a:b}')).toEqual(['{a:b}']);
    expect(pathSegments('//pets/:x/')).toEqual(['pets', 'x']);
    expect(pathSegments('/')).toEqual([]);
  });

  it('marks the verb of a custom method, and nothing else, through readPath', () => {
    expect(readPath('/pets/{petId}:adopt')).toEqual([
      { text: 'pets', customMethod: false },
      { text: '{petId}', customMethod: false },
      { text: 'adopt', customMethod: true },
    ]);
    expect(readPath('/pets:batchGet').map((s) => s.customMethod)).toEqual([false, true]);
    expect(readPath('/pets/{petId}/adopt').map((s) => s.customMethod)).toEqual([false, false, false]);
    expect(readPath('/{a:b}')).toEqual([{ text: '{a:b}', customMethod: false }]);
  });
});

describe('readPath: a colon that is not a custom method (issue #378)', () => {
  const service = svc('Files', []);

  it('keeps a colon inside any braces of a segment, not only braces that start it', () => {
    expect(readPath('/v1/files/file-{file_path:path}')).toEqual([
      { text: 'v1', customMethod: false },
      { text: 'files', customMethod: false },
      { text: 'file-{file_path:path}', customMethod: false },
    ]);
    expect(readPath('/v1/files/file-{file_path:path}:download')).toEqual([
      { text: 'v1', customMethod: false },
      { text: 'files', customMethod: false },
      { text: 'file-{file_path:path}', customMethod: false },
      { text: 'download', customMethod: true },
    ]);
    expect(pathSegments('/files/{a}.{b:c}')).toEqual(['files', '{a}.{b:c}']);
    expect(pathSegments('/files/{a:b}:{c:d}')).toEqual(['files', '{a:b}', '{c:d}']);
  });

  it('keeps a segment with several colons whole: AIP-136 appends a single custom method', () => {
    expect(readPath('/things/urn:pet:1')).toEqual([
      { text: 'things', customMethod: false },
      { text: 'urn:pet:1', customMethod: false },
    ]);
    expect(pathSegments('/things/{id}:a:b')).toEqual(['things', '{id}:a:b']);
    expect(readPath('/things/urn:pet').map((s) => s.customMethod)).toEqual([false, false, true]);
    // Colons inside braces do not count, and a doubled colon counts as several.
    expect(pathSegments('/pets/{a:b}:x:y')).toEqual(['pets', '{a:b}:x:y']);
    expect(pathSegments('/pets::batchGet')).toEqual(['pets::batchGet']);
  });

  it('reads a colon at the edge of a segment and an unclosed brace as before (#461 review)', () => {
    expect(readPath('/pets/:adopt')).toEqual([
      { text: 'pets', customMethod: false },
      { text: 'adopt', customMethod: true },
    ]);
    expect(pathSegments('/pets:')).toEqual(['pets']);
    expect(pathSegments('/{petId}:')).toEqual(['{petId}']);
    expect(readPath('/{x:y')).toEqual([
      { text: '{x', customMethod: false },
      { text: 'y', customMethod: true },
    ]);
  });

  it('reads a segment kept whole for its several colons as a literal, even when a parameter opens it', () => {
    const params = ['{petId}', '{pet:id}', '{tag}.json', '{a}.{b:c}', '{x'];
    const literals = ['{petId}:adopt:now', '{a:b}:x:y', 'urn:pet:1', 'file-{file_path:path}', 'pets'];
    expect(params.filter((segment) => !isParameterSegment(segment))).toEqual([]);
    expect(literals.filter((segment) => isParameterSegment(segment))).toEqual([]);
  });

  it('names a segment kept whole for its several colons from its text, even one that ends with a parameter', () => {
    const pets = svc('Pets', [op('get', '/pets/{id}'), op('get', '/pets/{id}:a:b{ext}')]);
    expect(pets.operations.map((o) => deriveMethodName(o, pets))).toEqual(['get_pet', 'list_{id}:a:b{ext}']);
    expect(findResolvedMethodCollisions(resolveOperations(spec([pets])))).toEqual([]);
  });

  it('names an action after a segment kept whole for its several colons from that segment, not from the collection before it (#461 review)', () => {
    // The action's context skips parameters only, so `{id}:a:b` is the
    // resource and the name does not collide with the action on `/pets`.
    const pets = svc('Pets', [op('post', '/pets/{id}:a:b/verify'), op('post', '/pets/verify')]);
    expect(pets.operations.map((o) => deriveMethodName(o, pets))).toEqual(['verify_{id}:a:b', 'verify_pet']);
    expect(findResolvedMethodCollisions(resolveOperations(spec([pets])))).toEqual([]);
    // A parameter segment that does not end in `}` is skipped as before.
    expect(deriveMethodName(op('post', '/tags/{tag}.json/verify'), service)).toBe('verify_tag');
  });

  it('names the issue repro as the segments read before #322, the custom method still split off', () => {
    // A literal segment is snake-cased as written, so the segment kept whole
    // names the GET as `file-{file_path}` names it, never the cut `list_path}`.
    expect(deriveMethodName(op('get', '/v1/files/file-{file_path}'), service)).toBe('list_file_{file_path}');
    expect(deriveMethodName(op('get', '/v1/files/file-{file_path:path}'), service)).toBe('list_file_{file_path:path}');
    expect(deriveMethodName(op('post', '/v1/files/file-{file_path:path}:download'), service)).toBe('create_download');
    expect(deriveMethodName(op('get', '/things/urn:pet:1'), service)).toBe('list_urn:pet:1');
  });
});

// ---------------------------------------------------------------------------
// deriveMethodName — algorithm unit tests
// ---------------------------------------------------------------------------

describe('deriveMethodName', () => {
  const service = svc('TestService', []);

  describe('CRUD operations', () => {
    it('GET on collection → list_<plural>', () => {
      expect(deriveMethodName(op('get', '/users'), service)).toBe('list_users');
    });

    it('GET with trailing {id} → get_<singular>', () => {
      expect(deriveMethodName(op('get', '/users/{id}'), service)).toBe('get_user');
    });

    it('POST on collection → create_<singular> (creating one item)', () => {
      expect(deriveMethodName(op('post', '/users'), service)).toBe('create_user');
    });

    it('PUT on resource → update_<singular>', () => {
      expect(deriveMethodName(op('put', '/users/{id}'), service)).toBe('update_user');
    });

    it('PATCH on resource → update_<singular>', () => {
      expect(deriveMethodName(op('patch', '/users/{id}'), service)).toBe('update_user');
    });

    it('DELETE on resource → delete_<singular>', () => {
      expect(deriveMethodName(op('delete', '/users/{id}'), service)).toBe('delete_user');
    });
  });

  describe('action verbs', () => {
    it('terminal verify → verify_<resource>', () => {
      expect(deriveMethodName(op('post', '/auth/challenges/{id}/verify'), service)).toBe('verify_challenge');
    });

    it('terminal enroll → enroll_<resource>', () => {
      expect(deriveMethodName(op('post', '/auth/factors/enroll'), service)).toBe('enroll_factor');
    });

    it('terminal confirm → confirm_<resource>', () => {
      expect(deriveMethodName(op('post', '/password_reset/confirm'), service)).toBe('confirm_password_reset');
    });

    it('terminal challenge → challenge_<resource>', () => {
      expect(deriveMethodName(op('post', '/auth/factors/{id}/challenge'), service)).toBe('challenge_factor');
    });

    it('terminal accept → accept_<resource>', () => {
      expect(deriveMethodName(op('post', '/invitations/{id}/accept'), service)).toBe('accept_invitation');
    });

    it('terminal revoke → revoke_<resource>', () => {
      expect(deriveMethodName(op('post', '/invitations/{id}/revoke'), service)).toBe('revoke_invitation');
    });

    it('terminal send → send_<resource>', () => {
      expect(deriveMethodName(op('post', '/users/{id}/email_verification/send'), service)).toBe(
        'send_email_verification',
      );
    });

    it('terminal disable → disable_<resource>', () => {
      expect(deriveMethodName(op('put', '/feature-flags/{slug}/disable'), service)).toBe('disable_feature_flag');
    });

    it('terminal enable → enable_<resource>', () => {
      expect(deriveMethodName(op('put', '/feature-flags/{slug}/enable'), service)).toBe('enable_feature_flag');
    });

    it('terminal complete → complete_<resource>', () => {
      expect(deriveMethodName(op('post', '/authkit/oauth2/complete'), service)).toBe('complete_oauth2');
    });

    it('reads a custom method written after a colon as the terminal verb (issue #269)', () => {
      expect(deriveMethodName(op('post', '/auth/challenges/{id}:verify'), service)).toBe('verify_challenge');
      expect(deriveMethodName(op('post', '/auth/factors:enroll'), service)).toBe('enroll_factor');
      expect(deriveMethodName(op('put', '/feature-flags/{slug}:disable'), service)).toBe('disable_feature_flag');
    });

    it('names a custom method with no recognised verb exactly like its slash form (issue #269)', () => {
      expect(deriveMethodName(op('post', '/pets/{petId}:adopt'), service)).toBe('create_pet_adopt');
      expect(deriveMethodName(op('post', '/pets/{petId}:adopt'), service)).toBe(
        deriveMethodName(op('post', '/pets/{petId}/adopt'), service),
      );
      expect(deriveMethodName(op('post', '/pets:batchGet'), service)).toBe(
        deriveMethodName(op('post', '/pets/batchGet'), service),
      );
    });

    it('terminal authorize → authorize_<resource>', () => {
      expect(deriveMethodName(op('post', '/data-integrations/{slug}/authorize'), service)).toBe(
        'authorize_data_integration',
      );
    });

    it('terminal deactivate → deactivate_<resource>', () => {
      expect(deriveMethodName(op('put', '/organization_memberships/{id}/deactivate'), service)).toBe(
        'deactivate_organization_membership',
      );
    });

    it('terminal reactivate → reactivate_<resource>', () => {
      expect(deriveMethodName(op('put', '/organization_memberships/{id}/reactivate'), service)).toBe(
        'reactivate_organization_membership',
      );
    });
  });

  describe('singularization', () => {
    it('singularizes collection POST (a create operation makes one item)', () => {
      expect(deriveMethodName(op('post', '/organizations'), service)).toBe('create_organization');
    });

    it('singularizes with trailing param', () => {
      expect(deriveMethodName(op('get', '/directories/{id}'), service)).toBe('get_directory');
    });

    it('preserves -ss words', () => {
      expect(deriveMethodName(op('get', '/access/{id}'), service)).toBe('get_access');
    });
  });

  describe('nested paths', () => {
    it('uses terminal segment for resource noun', () => {
      expect(deriveMethodName(op('get', '/user_management/users'), service)).toBe('list_users');
    });

    it('nested resource with trailing param', () => {
      expect(deriveMethodName(op('get', '/user_management/users/{id}'), service)).toBe('get_user');
    });

    it('deeply nested action verb gets resource context', () => {
      expect(deriveMethodName(op('post', '/user_management/users/{id}/email_change/confirm'), service)).toBe(
        'confirm_email_change',
      );
    });
  });

  describe('edge cases', () => {
    it('root-level path produces fallback name', () => {
      expect(deriveMethodName(op('get', '/'), service)).toBe('list_root');
    });

    it('path with only params produces fallback', () => {
      // Unlikely but exercised for robustness
      expect(deriveMethodName(op('get', '/{id}'), service)).toBe('list_root');
    });

    it('hyphenated segments converted to snake_case', () => {
      expect(deriveMethodName(op('get', '/feature-flags'), service)).toBe('list_feature_flags');
    });

    it('by_token sub-path for GET → get_<resource>_by_token', () => {
      expect(deriveMethodName(op('get', '/user_management/invitations/by_token/{token}'), service)).toBe(
        'get_by_token',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// snakeCaseOperationName — the operationId branch's own converter
// ---------------------------------------------------------------------------

describe('snakeCaseOperationName (#472 review)', () => {
  it('reads a boundary at a lower-to-upper step, as a path segment is read', () => {
    expect(snakeCaseOperationName('createPet')).toBe('create_pet');
    expect(snakeCaseOperationName('getAuthorizationUrl')).toBe('get_authorization_url');
    expect(snakeCaseOperationName('list')).toBe('list');
  });

  it('reads an acronym the parser spelled in capitals as a word of its own', () => {
    expect(snakeCaseOperationName('getSSOAuthorizationUrl')).toBe('get_sso_authorization_url');
    expect(snakeCaseOperationName('createJWTToken')).toBe('create_jwt_token');
    expect(snakeCaseOperationName('createM2MApp')).toBe('create_m2m_app');
    expect(snakeCaseOperationName('HTTPClient')).toBe('http_client');
    expect(snakeCaseOperationName('getJWT')).toBe('get_jwt');
  });

  it('keeps a digit in the word it was written in, and splits before a capitalized word after it', () => {
    expect(snakeCaseOperationName('getV2Users')).toBe('get_v2_users');
    expect(snakeCaseOperationName('getOAuth2Token')).toBe('get_oauth2_token');
    expect(snakeCaseOperationName('create_m2m_app')).toBe('create_m2m_app');
  });

  it("puts the parser's `OAuth` spelling back together", () => {
    expect(snakeCaseOperationName('getOAuthToken')).toBe('get_oauth_token');
    expect(snakeCaseOperationName('OAuthToken')).toBe('oauth_token');
    expect(snakeCaseOperationName('oauthToken')).toBe('oauth_token');
    // Only that spelling: a lone `o` before any other word is left as a word.
    expect(snakeCaseOperationName('getOAuthorization')).toBe('get_o_authorization');
  });

  it('treats any character that is not a letter or digit as a separator, a run of them as one', () => {
    expect(snakeCaseOperationName('get-sso-authorization-url')).toBe('get_sso_authorization_url');
    expect(snakeCaseOperationName('list-pets')).toBe('list_pets');
    expect(snakeCaseOperationName('pets:adopt')).toBe('pets_adopt');
    expect(snakeCaseOperationName('pets.adopt')).toBe('pets_adopt');
    expect(snakeCaseOperationName('pets/adopt')).toBe('pets_adopt');
    expect(snakeCaseOperationName('search pets')).toBe('search_pets');
    expect(snakeCaseOperationName('searchPets[1]')).toBe('search_pets_1');
    expect(snakeCaseOperationName('--list--pets--')).toBe('list_pets');
    expect(snakeCaseOperationName('')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// resolveOperations — integration tests
// ---------------------------------------------------------------------------

describe('resolveOperations', () => {
  it('resolves without hints using algorithm', () => {
    const s = spec([svc('Users', [op('get', '/users'), op('get', '/users/{id}'), op('post', '/users')])]);

    const resolved = resolveOperations(s);
    expect(resolved).toHaveLength(3);
    expect(resolved[0].methodName).toBe('list_users');
    expect(resolved[1].methodName).toBe('get_user');
    expect(resolved[2].methodName).toBe('create_user');
    // No mount override — stays on original service
    expect(resolved[0].mountOn).toBe('Users');
  });

  it('applies name hint override', () => {
    const s = spec([svc('SSO', [op('get', '/sso/authorize')])]);
    const hints: Record<string, OperationHint> = {
      'GET /sso/authorize': { name: 'get_authorization_url' },
    };

    const resolved = resolveOperations(s, hints);
    expect(resolved[0].methodName).toBe('get_authorization_url');
  });

  describe('operationNaming: operationId prefers the operationId-derived name', () => {
    /** An operation the document named: `name` is what the parser made of the id. */
    function named(httpMethod: HttpMethod, path: string, operationId: string, name: string): Operation {
      return { ...op(httpMethod, path, name), operationId };
    }

    it('snake_cases the operationId-derived name instead of deriving one from the path', () => {
      const s = spec([
        svc('SSO', [
          named('get', '/sso/authorize', 'getAuthorizationUrl', 'getAuthorizationUrl'),
          named('post', '/sso/token', 'exchangeCode', 'exchangeCode'),
          named('get', '/sso/profile', 'getProfileAndToken', 'getProfileAndToken'),
        ]),
      ]);

      const resolved = resolveOperations(s, undefined, undefined, 'operationId');
      expect(resolved.map((r) => r.methodName)).toEqual([
        'get_authorization_url',
        'exchange_code',
        'get_profile_and_token',
      ]);
      // The algorithm alone would have said otherwise for every one of them.
      expect(deriveMethodName(s.services[0].operations[0], s.services[0])).toBe('authorize_sso');
    });

    it('is opt-in: the default keeps every name path-derived, operationId or not', () => {
      const s = spec([svc('SSO', [named('get', '/sso/authorize', 'getAuthorizationUrl', 'getAuthorizationUrl')])]);

      expect(resolveOperations(s)[0].methodName).toBe('authorize_sso');
      expect(resolveOperations(s, undefined, undefined, 'path')[0].methodName).toBe('authorize_sso');
    });

    it('reads the parser-spelled name, not the raw id, so an operationIdTransform is honoured', () => {
      // `AgentBlueprintsController_create` is spelled `create` by the WorkOS transform.
      const s = spec([
        svc('AgentBlueprints', [named('post', '/agent_blueprints', 'AgentBlueprintsController_create', 'create')]),
      ]);

      expect(resolveOperations(s, undefined, undefined, 'operationId')[0].methodName).toBe('create');
    });

    it('still yields to an explicit name hint', () => {
      const s = spec([svc('SSO', [named('get', '/sso/authorize', 'getAuthorizationUrl', 'getAuthorizationUrl')])]);
      const hints: Record<string, OperationHint> = { 'GET /sso/authorize': { name: 'authorize' } };

      expect(resolveOperations(s, hints, undefined, 'operationId')[0].methodName).toBe('authorize');
    });

    it('leaves a path-named operation to the algorithm, whatever name the parser gave it', () => {
      const s = spec([svc('SSO', [op('get', '/sso/authorize', 'listAuthorize2')])]);

      expect(resolveOperations(s, undefined, undefined, 'operationId')[0].methodName).toBe('authorize_sso');
    });

    it('keeps the word boundaries of an acronym the parser spelled in capitals (#472 review)', () => {
      // `name` is what the parser's camelCase makes of each id with no
      // transform: a known acronym stays in capitals, an overload marker goes.
      const s = spec([
        svc('Pets', [
          named('get', '/sso/authorization-url', 'get-sso-authorization-url', 'getSSOAuthorizationUrl'),
          named('post', '/m2m/apps', 'create_m2m_app', 'createM2MApp'),
          named('post', '/jwt/tokens', 'createJWTToken', 'createJWTToken'),
          named('get', '/pets', 'list-pets', 'listPets'),
          named('post', '/pets', 'createPet', 'createPet'),
          named('get', '/pets/search', 'searchPets[1]', 'searchPets'),
        ]),
      ]);

      expect(resolveOperations(s, undefined, undefined, 'operationId').map((r) => r.methodName)).toEqual([
        'get_sso_authorization_url',
        'create_m2m_app',
        'create_jwt_token',
        'list_pets',
        'create_pet',
        'search_pets',
      ]);
    });

    it('snake_cases an id a transform hands back as written, its own separators included (#472 review)', () => {
      // `operationIdTransform: (id) => id`: `name` is the id itself, so a
      // snake_case id that already is the wanted method name stays as it is,
      // and a `:` or `-` the id was written with becomes an underscore.
      const s = spec([
        svc('Pets', [
          named('get', '/sso/authorization-url', 'get-sso-authorization-url', 'get-sso-authorization-url'),
          named('post', '/m2m/apps', 'create_m2m_app', 'create_m2m_app'),
          named('post', '/jwt/tokens', 'createJWTToken', 'createJWTToken'),
          named('post', '/pets/{petId}:adopt', 'pets:adopt', 'pets:adopt'),
          named('get', '/pets', 'list-pets', 'list-pets'),
          named('post', '/pets', 'createPet', 'createPet'),
          named('get', '/pets/search', 'searchPets[1]', 'searchPets'),
        ]),
      ]);

      expect(resolveOperations(s, undefined, undefined, 'operationId').map((r) => r.methodName)).toEqual([
        'get_sso_authorization_url',
        'create_m2m_app',
        'create_jwt_token',
        'pets_adopt',
        'list_pets',
        'create_pet',
        'search_pets',
      ]);
    });

    it('does not change how a path segment is read under the default naming (#472 review)', () => {
      // The operationId converter is its own; `deriveMethodName` still reads a
      // path segment with the narrower one, so `path` names are what they were.
      const s = spec([
        svc('Pets', [
          named('get', '/sso/authorization-url', 'get-sso-authorization-url', 'getSSOAuthorizationUrl'),
          named('post', '/m2m/apps', 'create_m2m_app', 'createM2MApp'),
          named('post', '/jwt/tokens', 'createJWTToken', 'createJWTToken'),
          named('get', '/sso/SSOAuthorizationUrl', 'getSSOAuthorizationUrl', 'getSSOAuthorizationUrl'),
          named('post', '/jwt/JWTTokens', 'createJWTToken', 'createJWTToken'),
        ]),
      ]);

      const expected = [
        'list_authorization_url',
        'create_app',
        'create_token',
        'list_ssoauthorization_url',
        'create_jwttoken',
      ];
      expect(resolveOperations(s).map((r) => r.methodName)).toEqual(expected);
      expect(resolveOperations(s, undefined, undefined, 'path').map((r) => r.methodName)).toEqual(expected);
    });
  });

  it('applies mountOn hint override', () => {
    const s = spec([svc('Organizations', [op('get', '/organizations/{id}/audit_logs_retention')])]);
    const hints: Record<string, OperationHint> = {
      'GET /organizations/{id}/audit_logs_retention': { mountOn: 'AuditLogs' },
    };

    const resolved = resolveOperations(s, hints);
    expect(resolved[0].mountOn).toBe('AuditLogs');
  });

  it('applies mount rules at service level', () => {
    const s = spec([svc('Connections', [op('get', '/connections'), op('get', '/connections/{id}')])]);
    const mountRules = { Connections: 'SSO' };

    const resolved = resolveOperations(s, {}, mountRules);
    expect(resolved[0].mountOn).toBe('SSO');
    expect(resolved[1].mountOn).toBe('SSO');
  });

  it('per-operation mountOn hint overrides service-level mount rule', () => {
    const s = spec([svc('Connections', [op('get', '/connections'), op('get', '/connections/{id}')])]);
    const hints: Record<string, OperationHint> = {
      'GET /connections/{id}': { mountOn: 'CustomTarget' },
    };
    const mountRules = { Connections: 'SSO' };

    const resolved = resolveOperations(s, hints, mountRules);
    expect(resolved[0].mountOn).toBe('SSO'); // service-level rule
    expect(resolved[1].mountOn).toBe('CustomTarget'); // per-op override
  });

  it('applies trailing-* wildcard mount rules with longest-prefix and exact precedence', () => {
    const s = spec([
      svc('UserManagementUsers', [op('get', '/user_management/users')]),
      svc('UserManagementOrganizationMembershipGroups', [op('get', '/user_management/om/groups')]),
      svc('UserManagementDataProviders', [op('get', '/user_management/data_providers')]),
      svc('Vault', [op('get', '/vault/kv')]),
    ]);
    const mountRules = {
      'UserManagement*': 'UserManagement',
      'UserManagementOrganizationMembership*': 'OrganizationMembership',
      UserManagementDataProviders: 'Pipes',
    };

    const resolved = resolveOperations(s, {}, mountRules);
    expect(resolved[0].mountOn).toBe('UserManagement'); // wildcard
    expect(resolved[1].mountOn).toBe('OrganizationMembership'); // longer prefix wins
    expect(resolved[2].mountOn).toBe('Pipes'); // exact wins over wildcard
    expect(resolved[3].mountOn).toBe('Vault'); // no rule matches
  });

  it('per-operation mountOn hint overrides wildcard mount rule', () => {
    const s = spec([svc('UserManagementUsers', [op('get', '/user_management/users')])]);
    const hints: Record<string, OperationHint> = {
      'GET /user_management/users': { mountOn: 'CustomTarget' },
    };
    const mountRules = { 'UserManagement*': 'UserManagement' };

    const resolved = resolveOperations(s, hints, mountRules);
    expect(resolved[0].mountOn).toBe('CustomTarget');
  });

  it('builds wrappers for split hints', () => {
    const authOp = op('post', '/user_management/authenticate');
    authOp.response = { kind: 'model', name: 'AuthResponse' } as any;
    const s = spec([svc('UserManagementAuthentication', [authOp])]);

    const hints: Record<string, OperationHint> = {
      'POST /user_management/authenticate': {
        split: [
          {
            name: 'authenticate_with_password',
            targetVariant: 'PasswordSessionAuthenticateRequest',
            defaults: { grant_type: 'password' },
            inferFromClient: ['client_id', 'client_secret'],
            exposedParams: ['email', 'password'],
          },
          {
            name: 'authenticate_with_code',
            targetVariant: 'CodeSessionAuthenticateRequest',
            defaults: { grant_type: 'authorization_code' },
            inferFromClient: ['client_id', 'client_secret'],
            exposedParams: ['code'],
          },
        ],
      },
    };

    const resolved = resolveOperations(s, hints);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].wrappers).toHaveLength(2);

    const [pw, code] = resolved[0].wrappers!;
    expect(pw.name).toBe('authenticate_with_password');
    expect(pw.targetVariant).toBe('PasswordSessionAuthenticateRequest');
    expect(pw.defaults).toEqual({ grant_type: 'password' });
    expect(pw.inferFromClient).toEqual(['client_id', 'client_secret']);
    expect(pw.exposedParams).toEqual(['email', 'password']);
    expect(pw.responseModelName).toBe('AuthResponse');

    expect(code.name).toBe('authenticate_with_code');
    expect(code.exposedParams).toEqual(['code']);
  });

  it('ignores hints for nonexistent operations', () => {
    const s = spec([svc('Users', [op('get', '/users')])]);
    const hints: Record<string, OperationHint> = {
      'DELETE /nonexistent': { name: 'should_not_appear' },
    };

    const resolved = resolveOperations(s, hints);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].methodName).toBe('list_users');
  });

  it('unhinted operations always produce a name (never blocks)', () => {
    const s = spec([
      svc('NewService', [op('get', '/new_endpoints'), op('post', '/new_endpoints'), op('get', '/new_endpoints/{id}')]),
    ]);

    const resolved = resolveOperations(s);
    for (const r of resolved) {
      expect(r.methodName).toBeTruthy();
      expect(r.mountOn).toBe('NewService');
    }
  });

  it('wrappers without split produce undefined wrappers', () => {
    const s = spec([svc('SSO', [op('get', '/sso/profile')])]);
    const hints: Record<string, OperationHint> = {
      'GET /sso/profile': { name: 'get_profile' },
    };

    const resolved = resolveOperations(s, hints);
    expect(resolved[0].wrappers).toBeUndefined();
  });

  it('combines name + mountOn hints on the same operation', () => {
    const s = spec([svc('UserManagementSessionTokens', [op('get', '/sso/jwks/{id}')])]);
    const hints: Record<string, OperationHint> = {
      'GET /sso/jwks/{id}': { name: 'get_jwks' },
    };
    const mountRules = { UserManagementSessionTokens: 'UserManagement' };

    const resolved = resolveOperations(s, hints, mountRules);
    expect(resolved[0].methodName).toBe('get_jwks');
    expect(resolved[0].mountOn).toBe('UserManagement');
  });

  it('propagates operation-level defaults and inferFromClient', () => {
    const s = spec([svc('SSO', [op('get', '/sso/authorize')])]);
    const hints: Record<string, OperationHint> = {
      'GET /sso/authorize': {
        name: 'get_authorization_url',
        defaults: { response_type: 'code' },
        inferFromClient: ['client_id'],
      },
    };

    const resolved = resolveOperations(s, hints);
    expect(resolved[0].defaults).toEqual({ response_type: 'code' });
    expect(resolved[0].inferFromClient).toEqual(['client_id']);
  });

  it('defaults to empty defaults and inferFromClient when no hint', () => {
    const s = spec([svc('Users', [op('get', '/users')])]);

    const resolved = resolveOperations(s);
    expect(resolved[0].defaults).toEqual({});
    expect(resolved[0].inferFromClient).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// resolveMountTarget — mount rule matching unit tests
// ---------------------------------------------------------------------------

describe('resolveMountTarget', () => {
  it('returns the name unchanged when no rule matches', () => {
    expect(resolveMountTarget('Vault', { Connections: 'SSO' })).toBe('Vault');
    expect(resolveMountTarget('Vault', {})).toBe('Vault');
  });

  it('applies an exact rule', () => {
    expect(resolveMountTarget('Connections', { Connections: 'SSO' })).toBe('SSO');
  });

  it('applies a trailing-* prefix rule', () => {
    const mounts = { 'UserManagement*': 'UserManagement' };
    expect(resolveMountTarget('UserManagementUsers', mounts)).toBe('UserManagement');
    expect(resolveMountTarget('UserManagementSessionTokens', mounts)).toBe('UserManagement');
  });

  it('a wildcard prefix matches its own bare name', () => {
    expect(resolveMountTarget('UserManagement', { 'UserManagement*': 'UserManagement' })).toBe('UserManagement');
  });

  it('exact rule wins over a matching wildcard', () => {
    const mounts = {
      'UserManagement*': 'UserManagement',
      UserManagementDataProviders: 'Pipes',
    };
    expect(resolveMountTarget('UserManagementDataProviders', mounts)).toBe('Pipes');
    expect(resolveMountTarget('UserManagementUsers', mounts)).toBe('UserManagement');
  });

  it('longest wildcard prefix wins regardless of key order', () => {
    const shortFirst = {
      'UserManagement*': 'UserManagement',
      'UserManagementOrganizationMembership*': 'OrganizationMembership',
    };
    const longFirst = {
      'UserManagementOrganizationMembership*': 'OrganizationMembership',
      'UserManagement*': 'UserManagement',
    };
    for (const mounts of [shortFirst, longFirst]) {
      expect(resolveMountTarget('UserManagementOrganizationMembershipGroups', mounts)).toBe('OrganizationMembership');
      expect(resolveMountTarget('UserManagementInvitations', mounts)).toBe('UserManagement');
    }
  });

  it('does not treat * as a mid-pattern wildcard', () => {
    // Only a trailing * is recognised; this key is neither an exact match for
    // any real service name nor a prefix pattern.
    expect(resolveMountTarget('UserManagementUsers', { 'User*Users': 'Nope' })).toBe('UserManagementUsers');
  });

  it('a bare * rule acts as a catch-all', () => {
    const mounts = { '*': 'Everything', Vault: 'Secrets' };
    expect(resolveMountTarget('Anything', mounts)).toBe('Everything');
    expect(resolveMountTarget('Vault', mounts)).toBe('Secrets'); // exact still wins
  });

  it('is re-exported from the package entry point', async () => {
    // Downstream tooling (e.g. openapi-spec's build-spec-changes, which maps an
    // oagen-diff report's pre-mount service names to post-mount targets) must be
    // able to import the canonical resolver instead of re-deriving it — a private
    // copy silently diverges when the mount-rules shape changes (exact → wildcard).
    const pkg = await import('../../src/index.js');
    expect(pkg.resolveMountTarget).toBe(resolveMountTarget);
    expect(pkg.resolveMountTarget('UserManagementRedirectUris', { 'UserManagement*': 'UserManagement' })).toBe(
      'UserManagement',
    );
  });
});

// ---------------------------------------------------------------------------
// findResolvedMethodCollisions
// ---------------------------------------------------------------------------

describe('findResolvedMethodCollisions', () => {
  // The real case: mount rules fold `agents.blueprints.tokens` and
  // `agents.credentials` onto one Agents service, so both `.../validate` POSTs
  // derive `create_validate`. Emitters abort on this, but only inside the
  // per-language matrix — `resolve` has to catch it first.
  const mountRules = { 'Agents*': 'Agents' };
  const collidingSpec = () =>
    spec([
      svc('AgentsBlueprintsTokens', [op('post', '/agents/blueprints/{agent_blueprint_id}/tokens/validate')]),
      svc('AgentsCredentials', [op('post', '/agents/credentials/validate')]),
    ]);

  it('reports two distinct paths that resolve to the same mounted method', () => {
    const collisions = findResolvedMethodCollisions(resolveOperations(collidingSpec(), undefined, mountRules));
    expect(collisions).toHaveLength(1);
    expect(collisions[0].key).toBe('Agents.create_validate');
    expect([collisions[0].first.path, collisions[0].second.path].sort()).toEqual([
      '/agents/blueprints/{agent_blueprint_id}/tokens/validate',
      '/agents/credentials/validate',
    ]);
  });

  it('reports nothing once a hint disambiguates the new path', () => {
    const hints: Record<string, OperationHint> = {
      'POST /agents/blueprints/{agent_blueprint_id}/tokens/validate': { name: 'validate_blueprint_token' },
    };
    expect(findResolvedMethodCollisions(resolveOperations(collidingSpec(), hints, mountRules))).toEqual([]);
  });

  // Every collision in one pass — fixing them one CI round-trip at a time is
  // the whack-a-mole this check exists to avoid.
  it('reports every colliding pair, not just the first', () => {
    const twoCollisions = spec([
      svc('AgentsBlueprintsTokens', [
        op('post', '/agents/blueprints/{id}/tokens/validate'),
        op('get', '/agents/blueprints/{id}/tokens/status'),
      ]),
      svc('AgentsCredentials', [op('post', '/agents/credentials/validate'), op('get', '/agents/credentials/status')]),
    ]);
    const keys = findResolvedMethodCollisions(resolveOperations(twoCollisions, undefined, mountRules))
      .map((c) => c.key)
      .sort();
    expect(keys).toEqual(['Agents.create_validate', 'Agents.list_status']);
  });

  it('is quiet on a spec with no collisions', () => {
    const clean = spec([svc('Agents', [op('post', '/agents/credentials/validate'), op('get', '/agents')])]);
    expect(findResolvedMethodCollisions(resolveOperations(clean, undefined, mountRules))).toEqual([]);
  });

  // Two verbs on one path are two distinct operations. Hinting both to the
  // same name is a genuine collision, and comparing paths alone accepts it.
  it('catches two HTTP methods on the same path resolving to one name', () => {
    const sameDifferentVerbs = spec([svc('Agents', [op('get', '/agents/status'), op('post', '/agents/status')])]);
    const hints: Record<string, OperationHint> = {
      'GET /agents/status': { name: 'status' },
      'POST /agents/status': { name: 'status' },
    };
    const collisions = findResolvedMethodCollisions(resolveOperations(sameDifferentVerbs, hints, mountRules));
    expect(collisions).toHaveLength(1);
    expect(collisions[0].key).toBe('Agents.status');
    expect([collisions[0].first.httpMethod, collisions[0].second.httpMethod].sort()).toEqual(['GET', 'POST']);
  });

  // The dedupe the path comparison was there for: one operation reachable
  // through two services must stay a single entry, not become a collision.
  it('does not flag one operation mounted from two services', () => {
    const shared = op('get', '/agents/status');
    const twoServices = spec([svc('AgentsAlpha', [shared]), svc('AgentsBeta', [shared])]);
    expect(findResolvedMethodCollisions(resolveOperations(twoServices, undefined, mountRules))).toEqual([]);
  });
});

// The wrapper metadata reads the response model with a function of its own,
// not with the `resolveResponseModelName` of the engine. The HTTP method must
// not change its answer either: a DELETE operation that declares a response
// body has the model of that body.
describe('wrappers of a DELETE operation', () => {
  function wrapperResponseModelName(response: Operation['response']): string | null {
    const deleteOp = op('delete', '/vault/v1/keys/{id}');
    deleteOp.response = response;
    const hints: Record<string, OperationHint> = {
      'DELETE /vault/v1/keys/{id}': {
        split: [{ name: 'delete_key', targetVariant: 'DeleteKeyRequest' }],
      },
    };

    const resolved = resolveOperations(spec([svc('Vault', [deleteOp])]), hints);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].wrappers).toHaveLength(1);
    return resolved[0].wrappers![0].responseModelName;
  }

  it('has the model that the response declares', () => {
    expect(wrapperResponseModelName({ kind: 'model', name: 'DeleteVaultKeyResponse' })).toBe('DeleteVaultKeyResponse');
  });

  it('has that model under a nullable wrapper', () => {
    expect(wrapperResponseModelName({ kind: 'nullable', inner: { kind: 'model', name: 'Role' } })).toBe('Role');
  });

  it('has no model when the response declares none', () => {
    expect(wrapperResponseModelName({ kind: 'primitive', type: 'unknown' })).toBeNull();
  });
});
