import { describe, it, expect } from 'vitest';
import { buildOverlayLookup } from '../../src/compat/overlay.js';
import type { ManifestEntry } from '../../src/compat/overlay.js';
import { nodeHints } from '../../src/compat/language-hints.js';
import type { ApiSurface } from '../../src/compat/types.js';
import type { ApiSpec, Operation, TypeRef } from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

// Follow-up of #825. The compat overlay maps a model to the name of its type
// in the existing SDK (`modelNameByIR`), and an emitter writes the model
// below that name. Two defects of a full run, and one of them of a
// public-client run too:
//
// 1. The operation match gave one SDK type to two models. An emitter then
//    wrote two models below one name, and one of them had no file.
// 2. The match on the fields gave an SDK type to the first model of the
//    document that fits it. A model with 3 of its 4 fields in the type took
//    it before the model with each field of the type.
//
// Now an SDK type goes to one model at most, in each run, and to the model
// that fits it best. Equal scores go to the first model of the document. A
// model that does not get the type keeps its own name.

const str: TypeRef = { kind: 'primitive', type: 'string' };
const model = (name: string): TypeRef => ({ kind: 'model', name });

interface Op {
  method: string;
  path: string;
  body?: TypeRef;
  response?: TypeRef;
}

/** A spec with one service. `models` gives the field names of each model, in the order of the document. */
function specOf(ops: Op[], models: Record<string, string[]>, enums: string[] = []): ApiSpec {
  const operations: Operation[] = ops.map((op, index) => ({
    name: `op${index}`,
    httpMethod: op.method as Operation['httpMethod'],
    path: op.path,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    ...(op.body ? { requestBody: op.body } : {}),
    response: op.response ?? str,
    errors: [],
    injectIdempotencyKey: false,
  }));
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.test.com',
    services: [{ name: 'Tokens', operations }],
    models: Object.entries(models).map(([name, fields]) => ({
      name,
      fields: fields.map((field) => ({ name: field, type: str, required: true })),
    })),
    enums: enums.map((name) => ({ name, values: [{ name: 'A', value: 'a' }] })),
    sdk: defaultSdkBehavior(),
  };
}

/** The SDK type of the body and of the response of the operation with the same index. */
interface Method {
  param?: string;
  returns?: string;
}

/** A surface with one class, and one method for each entry of `methods`: `tokens.op<N>(<param>): <returns>`. */
function surfaceOf(methods: Method[], interfaces: Record<string, string[]>): ApiSurface {
  return {
    language: 'node',
    extractedFrom: '/test',
    extractedAt: '2024-01-01T00:00:00Z',
    classes: {
      Tokens: {
        name: 'Tokens',
        methods: Object.fromEntries(
          methods.map((m, index) => [
            `op${index}`,
            [
              {
                name: `op${index}`,
                params: m.param ? [{ name: 'body', type: m.param, optional: false }] : [],
                returnType: m.returns ?? 'string',
                async: true,
              },
            ],
          ]),
        ),
        properties: {},
        constructorParams: [],
      },
    },
    interfaces: Object.fromEntries(
      Object.entries(interfaces).map(([name, fields]) => [
        name,
        {
          name,
          sourceFile: `src/${name}.ts`,
          fields: Object.fromEntries(fields.map((f) => [f, { name: f, type: 'string', optional: false }])),
          extends: [],
        },
      ]),
    ),
    typeAliases: {},
    enums: {},
    exports: {},
  };
}

/** The manifest of an SDK whose method `op<N>` is the operation with the same index. */
const manifestOf = (ops: Op[]): ManifestEntry[] =>
  ops.map((op, index) => ({
    operationId: `op${index}`,
    sdkResourceProperty: 'tokens',
    sdkMethodName: `op${index}`,
    httpMethod: op.method.toUpperCase(),
    path: op.path,
    pathParams: [],
    bodyFields: [],
    queryFields: [],
  }));

const entries = (map: Map<string, string>) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)));
const reversed = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).reverse());

/** The name that an emitter writes each type of the run below: the entry of a model, or the IR name. */
const writtenNames = (spec: Pick<ApiSpec, 'models' | 'enums'>, map: Map<string, string>): string[] => [
  ...spec.models.map((m) => map.get(m.name) ?? m.name),
  ...spec.enums.map((e) => e.name).filter((name) => !spec.models.some((m) => m.name === name)),
];

/** The models of `spec` with these names, as the option `written`. */
const writtenOf = (spec: ApiSpec, names: string[]) => ({
  models: spec.models.filter((m) => names.includes(m.name)),
  enums: spec.enums,
});

describe('the compat overlay gives an SDK type to one model, and to the model that fits it best (follow-up of #825)', () => {
  describe('the two documents of the follow-up', () => {
    // A. The SDK has one type, `Grant`, for the bodies of two operations.
    const grantOps: Op[] = [
      { method: 'post', path: '/a', body: model('Grant') },
      { method: 'post', path: '/b', body: model('GrantV2') },
    ];
    const grantModels = { Grant: ['a', 'b'], GrantV2: ['a', 'c'] };
    const grantSdk = surfaceOf([{ param: 'Grant' }, { param: 'Grant' }], { Grant: ['a', 'b'] });

    // B. `AdminSession` is before `Session`, with the fields of `Session` and one more.
    const sessionModels = {
      AdminSession: ['id', 'user_id', 'expires_at', 'admin_note'],
      Session: ['id', 'user_id', 'expires_at'],
    };
    const sessionSdk = surfaceOf([], { UserSession: ['id', 'user_id', 'expires_at'] });

    it('A: a full run does not give one SDK type to two models', () => {
      // Before: {"Grant":"Grant","GrantV2":"Grant"}.
      const spec = specOf(grantOps, grantModels);
      const lookup = buildOverlayLookup(grantSdk, manifestOf(grantOps), spec, nodeHints);
      expect(entries(lookup.modelNameByIR)).toEqual({ Grant: 'Grant' });
      expect(writtenNames(spec, lookup.modelNameByIR)).toEqual(['Grant', 'GrantV2']);
      // The model that does not get the type has no file of the SDK type.
      expect(lookup.fileBySymbol.get('Grant')).toBe('src/Grant.ts');
      expect(lookup.fileBySymbol.has('GrantV2')).toBe(false);
    });

    it('A: gives the same result with the operations and the models in the other order', () => {
      for (const ops of [grantOps, [...grantOps].reverse()]) {
        for (const models of [grantModels, reversed(grantModels)]) {
          const lookup = buildOverlayLookup(grantSdk, manifestOf(ops), specOf(ops, models), nodeHints);
          expect(entries(lookup.modelNameByIR)).toEqual({ Grant: 'Grant' });
        }
      }
    });

    it('B: the model that fits the SDK type best gets it, in each order of the document', () => {
      // Before: {"AdminSession":"UserSession"}. `AdminSession` has 3 of its 4
      // fields in the type (0.75), and `Session` has each field of it (1.0).
      for (const models of [sessionModels, reversed(sessionModels)]) {
        const lookup = buildOverlayLookup(sessionSdk, undefined, specOf([], models), nodeHints);
        expect(entries(lookup.modelNameByIR)).toEqual({ Session: 'UserSession' });
        expect(lookup.fileBySymbol.get('Session')).toBe('src/UserSession.ts');
        expect(lookup.fileBySymbol.has('AdminSession')).toBe(false);
      }
    });

    it('B: gives the same entry in a public-client run that does not write the first model', () => {
      for (const models of [sessionModels, reversed(sessionModels)]) {
        const spec = specOf([], models);
        const lookup = buildOverlayLookup(sessionSdk, undefined, spec, nodeHints, {
          written: writtenOf(spec, ['Session']),
          omittedFields: ['client_secret'],
        });
        expect(entries(lookup.modelNameByIR)).toEqual({ Session: 'UserSession' });
      }
    });

    it('B: a model that the run does not write keeps the SDK type that it fits best', () => {
      // The run writes `AdminSession` only. `Session` still takes part in the
      // match and takes the type. `AdminSession` gets no entry.
      const spec = specOf([], sessionModels);
      const lookup = buildOverlayLookup(sessionSdk, undefined, spec, nodeHints, {
        written: writtenOf(spec, ['AdminSession']),
      });
      expect(entries(lookup.modelNameByIR)).toEqual({});
    });
  });

  describe('two operations give one SDK type to two models', () => {
    // `POST /users` sends `CreateUser`, and `PUT /users/{id}` sends
    // `UpdateUser`. The SDK has one type for the two bodies.
    const ops: Op[] = [
      { method: 'post', path: '/users', body: model('CreateUser'), response: model('User') },
      { method: 'put', path: '/users/{id}', body: model('UpdateUser'), response: model('User') },
    ];
    const user = { User: ['id', 'email', 'name'] };
    const methods: Method[] = [
      { param: 'UserOptions', returns: 'User' },
      { param: 'UserOptions', returns: 'User' },
    ];

    it('keeps the type with the model that has more of its fields', () => {
      const models = { CreateUser: ['email', 'name', 'password'], UpdateUser: ['name', 'locale'], ...user };
      const surface = surfaceOf(methods, { UserOptions: ['email', 'name', 'password'], ...user });
      for (const order of [ops, [...ops].reverse()]) {
        for (const inOrder of [models, reversed(models)]) {
          const spec = specOf(order, inOrder);
          const lookup = buildOverlayLookup(surface, manifestOf(order), spec, nodeHints);
          expect(entries(lookup.modelNameByIR)).toEqual({ CreateUser: 'UserOptions', User: 'User' });
          const names = writtenNames(spec, lookup.modelNameByIR);
          expect(new Set(names).size).toBe(names.length);
          expect(lookup.fileBySymbol.get('CreateUser')).toBe('src/UserOptions.ts');
          expect(lookup.fileBySymbol.has('UpdateUser')).toBe(false);
        }
      }
    });

    it('keeps the type with that model in a public-client run too', () => {
      // Before, the option `distinctModelNames` of a public-client run dropped
      // the two entries: {"User":"User"}.
      const models = {
        AdminUser: ['email', 'name', 'password', 'role'],
        CreateUser: ['email', 'name', 'password'],
        UpdateUser: ['name', 'locale'],
        ...user,
      };
      const surface = surfaceOf(methods, { UserOptions: ['email', 'name', 'password'], ...user });
      for (const order of [ops, [...ops].reverse()]) {
        for (const inOrder of [models, reversed(models)]) {
          const spec = specOf(order, inOrder);
          // The run does not write `AdminUser`, which no operation reads.
          const written = writtenOf(spec, ['CreateUser', 'UpdateUser', 'User']);
          const lookup = buildOverlayLookup(surface, manifestOf(order), spec, nodeHints, {
            written,
            omittedFields: ['client_secret'],
          });
          expect(entries(lookup.modelNameByIR)).toEqual({ CreateUser: 'UserOptions', User: 'User' });
          const names = writtenNames(written, lookup.modelNameByIR);
          expect(new Set(names).size).toBe(names.length);
        }
      }
    });

    it('gives the type to the first model of the document when the two fit it equally', () => {
      // The order of the operations does not select the model. The order of
      // the models does: it is the order of the document.
      const models = { CreateUser: ['email', 'name'], UpdateUser: ['email', 'name'], ...user };
      const surface = surfaceOf(methods, { UserOptions: ['email', 'name'], ...user });
      for (const order of [ops, [...ops].reverse()]) {
        expect(
          entries(buildOverlayLookup(surface, manifestOf(order), specOf(order, models), nodeHints).modelNameByIR),
        ).toEqual({ CreateUser: 'UserOptions', User: 'User' });
        expect(
          entries(
            buildOverlayLookup(surface, manifestOf(order), specOf(order, reversed(models)), nodeHints).modelNameByIR,
          ),
        ).toEqual({ UpdateUser: 'UserOptions', User: 'User' });
      }
    });

    it('gives the type to the first model of the document when no model and no type has a field', () => {
      // Two unions and a union type: no field to compare.
      const models = { GrantAll: [], GrantPublic: [], ...user };
      const surface = surfaceOf(methods, { UserOptions: [], ...user });
      const unions: Op[] = [
        { ...ops[0], body: model('GrantAll') },
        { ...ops[1], body: model('GrantPublic') },
      ];
      const first = buildOverlayLookup(surface, manifestOf(unions), specOf(unions, models), nodeHints);
      expect(entries(first.modelNameByIR)).toEqual({ GrantAll: 'UserOptions', User: 'User' });
      const second = buildOverlayLookup(surface, manifestOf(unions), specOf(unions, reversed(models)), nodeHints);
      expect(entries(second.modelNameByIR)).toEqual({ GrantPublic: 'UserOptions', User: 'User' });
    });

    it('keeps the type with one of three models: two bodies and a response', () => {
      const three: Op[] = [...ops, { method: 'get', path: '/me', response: model('Profile') }];
      const models = {
        CreateUser: ['email', 'name', 'password'],
        UpdateUser: ['name', 'locale'],
        Profile: ['email', 'name', 'password', 'avatar'],
        ...user,
      };
      const surface = surfaceOf([...methods, { returns: 'UserOptions' }], {
        UserOptions: ['email', 'name', 'password', 'avatar'],
        ...user,
      });
      for (const inOrder of [models, reversed(models)]) {
        const spec = specOf(three, inOrder);
        const lookup = buildOverlayLookup(surface, manifestOf(three), spec, nodeHints);
        expect(entries(lookup.modelNameByIR)).toEqual({ Profile: 'UserOptions', User: 'User' });
        const names = writtenNames(spec, lookup.modelNameByIR);
        expect(new Set(names).size).toBe(names.length);
      }
    });

    it('gives the model that does not get the type the SDK type of its own name', () => {
      // `UpdateUser` does not get `UserOptions`. The SDK has a type
      // `UpdateUser`, and `Profile` took it by its fields while `UpdateUser`
      // had `UserOptions`. The model with the name gets the type back.
      const models = {
        CreateUser: ['email', 'name', 'password'],
        UpdateUser: ['name', 'locale', 'avatar'],
        Profile: ['name', 'locale', 'avatar', 'bio'],
        ...user,
      };
      const surface = surfaceOf(methods, {
        UserOptions: ['email', 'name', 'password'],
        UpdateUser: ['name', 'locale', 'avatar'],
        ...user,
      });
      const spec = specOf(ops, models);
      const lookup = buildOverlayLookup(surface, manifestOf(ops), spec, nodeHints);
      expect(entries(lookup.modelNameByIR)).toEqual({
        CreateUser: 'UserOptions',
        UpdateUser: 'UpdateUser',
        User: 'User',
      });
      expect(writtenNames(spec, lookup.modelNameByIR)).toEqual(['UserOptions', 'UpdateUser', 'Profile', 'User']);
      expect(lookup.fileBySymbol.has('Profile')).toBe(false);
    });

    it('keeps the type of the operation with the one model that has it', () => {
      // One operation, one model: the match does not read the fields, as before.
      const one = [ops[1]];
      const models = { UpdateUser: ['name', 'locale'], ...user };
      const surface = surfaceOf([methods[1]], { UserOptions: ['email', 'name', 'password'], ...user });
      const lookup = buildOverlayLookup(surface, manifestOf(one), specOf(one, models), nodeHints);
      expect(entries(lookup.modelNameByIR)).toEqual({ UpdateUser: 'UserOptions', User: 'User' });
    });

    describe('with omittedFields', () => {
      // The SDK type has no `client_secret`. `CodeGrant` keeps the field, and
      // it has three fields of the type. `Exchange` has one field of the type.
      const grantOps: Op[] = [
        { method: 'get', path: '/grant', response: model('CodeGrant') },
        { method: 'post', path: '/exchange', body: model('Exchange') },
      ];
      const models = {
        CodeGrant: ['client_id', 'client_secret', 'code', 'grant_type'],
        Exchange: ['code', 'verifier'],
      };
      const surface = surfaceOf([{ returns: 'CodeGrantOptions' }, { param: 'CodeGrantOptions' }], {
        CodeGrantOptions: ['clientId', 'code', 'grantType'],
      });
      const omittedFields = ['client_secret'];

      it('without the option, keeps the type with the model that has more of its fields', () => {
        const lookup = buildOverlayLookup(surface, manifestOf(grantOps), specOf(grantOps, models), nodeHints);
        expect(entries(lookup.modelNameByIR)).toEqual({ CodeGrant: 'CodeGrantOptions' });
      });

      it('does not keep an SDK type without the field with the model that has the field', () => {
        for (const inOrder of [models, reversed(models)]) {
          const lookup = buildOverlayLookup(surface, manifestOf(grantOps), specOf(grantOps, inOrder), nodeHints, {
            omittedFields,
          });
          expect(entries(lookup.modelNameByIR)).toEqual({ Exchange: 'CodeGrantOptions' });
        }
      });

      it('drops each entry when each of the models has the field', () => {
        // Before, with `distinctModelNames`, the two entries were dropped too.
        const both = { ...models, Exchange: ['code', 'verifier', 'client_secret'] };
        const lookup = buildOverlayLookup(surface, manifestOf(grantOps), specOf(grantOps, both), nodeHints, {
          omittedFields,
        });
        expect(entries(lookup.modelNameByIR)).toEqual({});
      });

      it('leaves the type of the operation with the one model that has it, as before', () => {
        const one = [grantOps[0]];
        const lookup = buildOverlayLookup(
          surfaceOf([{ returns: 'CodeGrantOptions' }], { CodeGrantOptions: ['clientId', 'code', 'grantType'] }),
          manifestOf(one),
          specOf(one, models),
          nodeHints,
          { omittedFields },
        );
        expect(entries(lookup.modelNameByIR)).toEqual({ CodeGrant: 'CodeGrantOptions' });
      });

      it('keeps an SDK type that has the field with the model that has the field', () => {
        const withSecret = surfaceOf([{ returns: 'CodeGrantOptions' }, { param: 'CodeGrantOptions' }], {
          CodeGrantOptions: ['clientId', 'clientSecret', 'code', 'grantType'],
        });
        const lookup = buildOverlayLookup(withSecret, manifestOf(grantOps), specOf(grantOps, models), nodeHints, {
          omittedFields,
        });
        expect(entries(lookup.modelNameByIR)).toEqual({ CodeGrant: 'CodeGrantOptions' });
      });
    });
  });

  describe('the match on the fields', () => {
    const session = ['id', 'user_id', 'expires_at'];
    const adminSession = [...session, 'admin_note'];

    it('gives a model that does not get its best SDK type the next type that fits it', () => {
      // `AdminSession` fits `UserSession` best (0.75), and `Session` fits it
      // better (1.0). `StaffSession` is the next type for `AdminSession`
      // (4 of 6 fields), and `Session` does not fit it (3 of 6).
      // Before: {"AdminSession":"UserSession"}, and `Session` had no entry.
      const models = { AdminSession: adminSession, Session: session };
      const surface = surfaceOf([], { UserSession: session, StaffSession: [...adminSession, 'region', 'badge'] });
      for (const inOrder of [models, reversed(models)]) {
        const lookup = buildOverlayLookup(surface, undefined, specOf([], inOrder), nodeHints);
        expect(entries(lookup.modelNameByIR)).toEqual({ AdminSession: 'StaffSession', Session: 'UserSession' });
      }
    });

    it('gives no entry to a model that does not get its one SDK type', () => {
      const models = { AdminSession: adminSession, Session: session };
      const lookup = buildOverlayLookup(surfaceOf([], { UserSession: session }), undefined, specOf([], models));
      expect(entries(lookup.modelNameByIR)).toEqual({ Session: 'UserSession' });
      expect(writtenNames(specOf([], models), lookup.modelNameByIR)).toEqual(['AdminSession', 'UserSession']);
    });

    it('does not depend on the order of the document when no two scores are equal', () => {
      // `Wide` fits `Ten` (8 of 10) and `Eight` (7 of 9). `Wider` fits `Ten`
      // (9 of 10) and `Eight` (7 of 10). Before, with `Wide` first, `Wide`
      // took `Ten` and `Wider` got `Eight`.
      const ten = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
      const models = { Wide: ten.slice(0, 8), Wider: ten.slice(0, 9) };
      const types = { Ten: ten, Eight: [...ten.slice(0, 7), 'x'] };
      for (const inOrder of [models, reversed(models)]) {
        for (const interfaces of [types, reversed(types)]) {
          const lookup = buildOverlayLookup(surfaceOf([], interfaces), undefined, specOf([], inOrder), nodeHints);
          expect(entries(lookup.modelNameByIR)).toEqual({ Wide: 'Eight', Wider: 'Ten' });
        }
      }
    });

    it('gives the SDK type to the first model of the document when two models fit it equally', () => {
      const models = { AdminUser: ['id', 'email', 'name'], User: ['id', 'email', 'name'] };
      const surface = surfaceOf([], { Member: ['id', 'email', 'name'] });
      expect(entries(buildOverlayLookup(surface, undefined, specOf([], models)).modelNameByIR)).toEqual({
        AdminUser: 'Member',
      });
      expect(entries(buildOverlayLookup(surface, undefined, specOf([], reversed(models))).modelNameByIR)).toEqual({
        User: 'Member',
      });
    });

    it('reads two equal scores of two sizes as equal', () => {
      // `Small` has 4 of the 6 fields of the type, and `Large` has the 6 and
      // 3 more: 4/6 and 6/9. The first model of the document gets the type.
      const six = ['a', 'b', 'c', 'd', 'e', 'f'];
      const models = { Small: six.slice(0, 4), Large: [...six, 'g', 'h', 'i'] };
      const surface = surfaceOf([], { Six: six });
      expect(entries(buildOverlayLookup(surface, undefined, specOf([], models)).modelNameByIR)).toEqual({
        Small: 'Six',
      });
      expect(entries(buildOverlayLookup(surface, undefined, specOf([], reversed(models))).modelNameByIR)).toEqual({
        Large: 'Six',
      });
    });

    it('gives a model the first SDK type of the surface when it fits two types equally, as before', () => {
      const models = { User: ['id', 'email', 'name'] };
      const types = { Member: ['id', 'email', 'name'], Person: ['id', 'email', 'name'] };
      expect(entries(buildOverlayLookup(surfaceOf([], types), undefined, specOf([], models)).modelNameByIR)).toEqual({
        User: 'Member',
      });
      expect(
        entries(buildOverlayLookup(surfaceOf([], reversed(types)), undefined, specOf([], models)).modelNameByIR),
      ).toEqual({ User: 'Person' });
    });

    it('needs 60 % of the fields and three fields in common, as before', () => {
      // Each model is the one model that reads its type.
      const models = {
        Half: ['a', 'b', 'c', 'x', 'y', 'z'],
        TwoInCommon: ['m', 'n'],
        ThreeOfFive: ['p', 'q', 'r', 's', 't'],
      };
      const surface = surfaceOf([], {
        HalfType: ['a', 'b', 'c'],
        TwoType: ['m', 'n', 'o'],
        ThreeType: ['p', 'q', 'r'],
      });
      expect(entries(buildOverlayLookup(surface, undefined, specOf([], models)).modelNameByIR)).toEqual({
        ThreeOfFive: 'ThreeType',
      });
    });

    it('gives an SDK type to the model that has its name before the model that has its fields, as before', () => {
      // `Session` has each field of the type `UserSession`. The model
      // `UserSession` has two of them, and the name. `AuditEntry` has each
      // field of `AuditResponse`, which is the derived name of `Audit`.
      const models = {
        Session: ['id', 'user_id', 'expires_at'],
        UserSession: ['id', 'user_id'],
        AuditEntry: ['id', 'actor', 'action'],
        Audit: ['id', 'actor'],
      };
      const surface = surfaceOf([], {
        UserSession: ['id', 'user_id', 'expires_at'],
        AuditResponse: ['id', 'actor', 'action'],
      });
      for (const inOrder of [models, reversed(models)]) {
        const lookup = buildOverlayLookup(surface, undefined, specOf([], inOrder), nodeHints);
        expect(entries(lookup.modelNameByIR)).toEqual({ Audit: 'AuditResponse', UserSession: 'UserSession' });
      }
    });

    it('skips the match on the fields with strictModelMatch, as before', () => {
      const models = { AdminSession: adminSession, Session: session };
      const lookup = buildOverlayLookup(
        surfaceOf([], { UserSession: session }),
        undefined,
        specOf([], models),
        nodeHints,
        {
          strictModelMatch: true,
        },
      );
      expect(entries(lookup.modelNameByIR)).toEqual({});
    });

    describe('with omittedFields', () => {
      const grants = {
        CodeGrant: ['client_id', 'client_secret', 'code', 'grant_type'],
        CodeGrantCopy: ['client_id', 'code', 'grant_type'],
      };
      const omittedFields = ['client_secret'];

      it('does not give a free SDK type without the field to the model that has the field', () => {
        // The copy has the SDK type of its own name. A second type without
        // `client_secret` is free, and `CodeGrant` is the one model that
        // fits it. Without the option, `CodeGrant` takes it.
        const surface = surfaceOf([], {
          CodeGrantOptions: ['clientId', 'code', 'grantType'],
          CodeGrantCopy: grants.CodeGrantCopy,
        });
        for (const inOrder of [grants, reversed(grants)]) {
          const spec = specOf([], inOrder);
          expect(entries(buildOverlayLookup(surface, undefined, spec).modelNameByIR)).toEqual({
            CodeGrant: 'CodeGrantOptions',
            CodeGrantCopy: 'CodeGrantCopy',
          });
          const lookup = buildOverlayLookup(surface, undefined, spec, undefined, { omittedFields });
          expect(entries(lookup.modelNameByIR)).toEqual({ CodeGrantCopy: 'CodeGrantCopy' });
        }
      });

      it('gives each of the two models the SDK type with its fields', () => {
        const surface = surfaceOf([], {
          CodeGrantResult: ['clientId', 'clientSecret', 'code', 'grantType'],
          CodeGrantOptions: ['clientId', 'code', 'grantType'],
        });
        for (const inOrder of [grants, reversed(grants)]) {
          for (const options of [undefined, { omittedFields }]) {
            const lookup = buildOverlayLookup(surface, undefined, specOf([], inOrder), undefined, options);
            expect(entries(lookup.modelNameByIR)).toEqual({
              CodeGrant: 'CodeGrantResult',
              CodeGrantCopy: 'CodeGrantOptions',
            });
          }
        }
      });

      it('gives an SDK type with the field to the model that has the field, in each order of the spec', () => {
        // Before, the copy took the type when it was the first model: 3 of 4 fields.
        const surface = surfaceOf([], { CodeGrantOptions: ['clientId', 'clientSecret', 'code', 'grantType'] });
        for (const inOrder of [grants, reversed(grants)]) {
          for (const options of [undefined, { omittedFields }]) {
            const lookup = buildOverlayLookup(surface, undefined, specOf([], inOrder), undefined, options);
            expect(entries(lookup.modelNameByIR)).toEqual({ CodeGrant: 'CodeGrantOptions' });
          }
        }
      });
    });
  });

  describe('each document of a family', () => {
    // A small generator with a fixed seed: the same documents in each run.
    const random = (seed: number) => {
      let state = seed;
      return (bound: number): number => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return Math.floor((state / 2147483648) * bound);
      };
    };
    const FIELDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
    /** Between `least` and 7 fields of the ten. */
    const someFields = (next: (bound: number) => number, least: number): string[] => {
      const count = least + next(8 - least);
      const pool = [...FIELDS];
      const picked: string[] = [];
      for (let i = 0; i < count; i++) picked.push(pool.splice(next(pool.length), 1)[0]);
      return picked;
    };
    /** The score of a model and an SDK type as two integers: the fields in common, and the fields of the two. */
    const scoreOf = (a: string[], b: string[]) => {
      const common = a.filter((field) => b.includes(field)).length;
      return { common, all: a.length + b.length - common };
    };
    const better = (x: { common: number; all: number }, y: { common: number; all: number }) =>
      x.common * y.all > y.common * x.all;
    /** A model can get an SDK type by its fields: 60 % of the fields of the two, and three fields or half of the model. */
    const fits = (fields: string[], type: string[]) => {
      const { common, all } = scoreOf(fields, type);
      return common / all >= 0.6 && common >= Math.max(3, Math.ceil(fields.length * 0.5));
    };

    it('the match on the fields leaves no model and no SDK type that fit each other better', () => {
      let withEntries = 0;
      let distinct = 0;
      for (let seed = 1; seed <= 300; seed++) {
        const next = random(seed);
        const models: Record<string, string[]> = {};
        const types: Record<string, string[]> = {};
        for (let i = 0; i < 2 + next(5); i++) models[`Model${i}`] = someFields(next, 3);
        for (let i = 0; i < 1 + next(5); i++) types[`Type${i}`] = someFields(next, 3);
        const spec = specOf([], models);
        const lookup = buildOverlayLookup(surfaceOf([], types), undefined, spec, nodeHints).modelNameByIR;
        if (lookup.size > 0) withEntries++;

        // One SDK type for one model, and each entry is a pair that fits.
        expect(new Set(lookup.values()).size, `seed ${seed}`).toBe(lookup.size);
        for (const [name, type] of lookup) expect(fits(models[name], types[type]), `seed ${seed}`).toBe(true);
        // No pair that fits is better than what its model and its type have.
        const modelOf = new Map([...lookup].map(([name, type]) => [type, name]));
        for (const [name, fields] of Object.entries(models)) {
          for (const [type, typeFields] of Object.entries(types)) {
            if (!fits(fields, typeFields) || lookup.get(name) === type) continue;
            const pair = scoreOf(fields, typeFields);
            const own = lookup.get(name);
            const holder = modelOf.get(type);
            const modelWants = own === undefined || better(pair, scoreOf(fields, types[own]));
            const typeWants = holder === undefined || better(pair, scoreOf(models[holder], typeFields));
            expect(modelWants && typeWants, `seed ${seed}: ${name} and ${type}`).toBe(false);
          }
        }
        // A second build gives the same map.
        expect([...buildOverlayLookup(surfaceOf([], types), undefined, spec, nodeHints).modelNameByIR]).toEqual([
          ...lookup,
        ]);
        // With no two equal scores, the order of the models and of the types does not change the result.
        const scores = Object.values(models).flatMap((fields) =>
          Object.values(types)
            .filter((type) => fits(fields, type))
            .map((type) => scoreOf(fields, type)),
        );
        const equal = scores.some((x, i) => scores.some((y, j) => i < j && !better(x, y) && !better(y, x)));
        if (!equal) {
          distinct++;
          const other = buildOverlayLookup(
            surfaceOf([], reversed(types)),
            undefined,
            specOf([], reversed(models)),
            nodeHints,
          ).modelNameByIR;
          expect(entries(other), `seed ${seed}`).toEqual(entries(lookup));
        }
      }
      // The family holds documents with a match, and documents with no two equal scores.
      expect(withEntries).toBeGreaterThan(100);
      expect(distinct).toBeGreaterThan(50);
    });

    it('no two types of the run have one name, with operations that share SDK types', () => {
      let shared = 0;
      for (let seed = 1; seed <= 300; seed++) {
        const next = random(seed);
        const models: Record<string, string[]> = {};
        const types: Record<string, string[]> = {};
        const modelCount = 2 + next(4);
        for (let i = 0; i < modelCount; i++) models[`Model${i}`] = someFields(next, 0);
        const typeNames = ['TypeA', 'TypeB', 'Model0', 'Model1', 'Status'];
        for (const name of typeNames) types[name] = someFields(next, 0);
        // Each model is the body of one operation, and the SDK method of that operation takes one of the types.
        const ops: Op[] = [];
        const methods: Method[] = [];
        for (let i = 0; i < modelCount; i++) {
          ops.push({ method: 'post', path: `/p${i}`, body: model(`Model${i}`) });
          methods.push({ param: typeNames[next(typeNames.length)] });
        }
        if (new Set(methods.map((m) => m.param)).size < methods.length) shared++;
        const surface = surfaceOf(methods, types);
        const spec = specOf(ops, models, ['Status']);
        const lookup = buildOverlayLookup(surface, manifestOf(ops), spec, nodeHints);
        const names = writtenNames(spec, lookup.modelNameByIR);
        expect(new Set(names).size, `seed ${seed}`).toBe(names.length);
        // The order of the operations does not change the result: each model has one operation.
        const order = ops.map((_, index) => index).reverse();
        const other = buildOverlayLookup(
          surfaceOf(
            order.map((index) => methods[index]),
            types,
          ),
          manifestOf(order.map((index) => ops[index])),
          specOf(
            order.map((index) => ops[index]),
            models,
            ['Status'],
          ),
          nodeHints,
        );
        expect(entries(other.modelNameByIR), `seed ${seed}`).toEqual(entries(lookup.modelNameByIR));
        // A run that writes some of the models: no two types of that run have one name.
        const written = writtenOf(
          spec,
          Object.keys(models).filter((_, index) => index % 2 === 0),
        );
        const partial = buildOverlayLookup(surface, manifestOf(ops), spec, nodeHints, { written });
        const partialNames = writtenNames(written, partial.modelNameByIR);
        expect(new Set(partialNames).size, `seed ${seed}`).toBe(partialNames.length);
        for (const name of partial.modelNameByIR.keys()) expect(written.models.map((m) => m.name)).toContain(name);
      }
      // The family holds documents where two operations take one SDK type.
      expect(shared).toBeGreaterThan(100);
    });
  });
});
