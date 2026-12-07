import { describe, it, expect } from 'vitest';
import { buildOverlayLookup } from '../../src/compat/overlay.js';
import type { ManifestEntry, OverlayOptions } from '../../src/compat/overlay.js';
import { nodeHints } from '../../src/compat/language-hints.js';
import type { ApiSurface } from '../../src/compat/types.js';
import type { ApiSpec, Operation, TypeRef } from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

// Follow-up of #825. The compat overlay maps a model to the name of its type
// in the existing SDK (`modelNameByIR`). Two limits kept a model from its
// type:
//
// 1. No match read a model or an SDK type with fewer than two fields: not
//    the match on the name, and not the match on the fields. A union has no
//    field. Thus a union and a model with one field had no entry without an
//    operation, and a model whose SDK type has one field took a second SDK
//    type that has its fields.
// 2. The operation match read `Operation.requestBody` only. The body of a
//    second media type, and a body that only `requestBodyContents` holds,
//    had no entry from the operation.
//
// Now a match on the exact name needs no number of fields, and the operation
// match reads the body of each media type. The limit of two fields stays for
// the match on the fields and for a derived name. The oracle: the surface of
// the SDK of a spec gives each model of that spec the entry of its own name.

const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const XML_TYPE = 'application/xml';

const str: TypeRef = { kind: 'primitive', type: 'string' };
const model = (name: string): TypeRef => ({ kind: 'model', name });
const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });

interface Op {
  method: string;
  path: string;
  /** The body of each media type, in the order of the document. */
  bodies?: Record<string, TypeRef>;
  response?: TypeRef;
}

/**
 * A spec with one service. `models` gives the field names of each model, in
 * the order of the document. `requestBody` is the body of the JSON entry,
 * or else of the form entry, as the parser reads it. An XML entry is in
 * `requestBodyContents` only.
 */
function specOf(ops: Op[], models: Record<string, string[]>, enums: string[] = []): ApiSpec {
  const operations: Operation[] = ops.map((op, index) => {
    const bodies = op.bodies ?? {};
    const read = [JSON_TYPE, FORM_TYPE].find((type) => type in bodies);
    return {
      name: `op${index}`,
      httpMethod: op.method as Operation['httpMethod'],
      path: op.path,
      pathParams: [],
      queryParams: [],
      headerParams: [],
      ...(read ? { requestBody: bodies[read] } : {}),
      ...(op.bodies
        ? {
            requestBodyContentTypes: Object.keys(bodies),
            requestBodyContents: Object.entries(bodies).map(([contentType, type]) => ({ contentType, type })),
          }
        : {}),
      response: op.response ?? str,
      errors: [],
      injectIdempotencyKey: false,
    };
  });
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

/** The SDK types of the parameters and of the result of the method of the operation with the same index. */
interface Method {
  params?: string[];
  returns?: string;
}

/** A surface with one class, and one method for each entry of `methods`: `tokens.op<N>(<params>): <returns>`. */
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
                params: (m.params ?? []).map((type, at) => ({ name: `body${at}`, type, optional: false })),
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
/** Each name with itself: the overlay of the SDK of the spec itself. */
const identity = (names: string[]) => Object.fromEntries([...names].sort().map((name) => [name, name]));

/** `modelNameByIR` of one build. */
const namesOf = (
  surface: ApiSurface,
  spec: ApiSpec,
  manifest?: ManifestEntry[],
  options?: OverlayOptions,
): Record<string, string> => entries(buildOverlayLookup(surface, manifest, spec, nodeHints, options).modelNameByIR);

/** The models of `spec` with these names, as the option `written`. */
const writtenOf = (spec: ApiSpec, names: string[]) => ({
  models: spec.models.filter((m) => names.includes(m.name)),
  enums: spec.enums,
});

describe('the compat overlay finds the SDK type of a small model and of each request body (follow-up of #825)', () => {
  describe('the three rows of the follow-up', () => {
    it('gives a union model the SDK type of its name, with no manifest', () => {
      // A union has no field. Before: {"CodeGrant":"CodeGrant","Token":"Token"}.
      const models = { Grant: [], CodeGrant: ['client_id', 'code'], Token: ['access_token', 'token_type'] };
      expect(namesOf(surfaceOf([], models), specOf([], models))).toEqual(identity(['Grant', 'CodeGrant', 'Token']));
    });

    it('gives the body of a second media type the SDK type of its parameter', () => {
      // The JSON body is `Grant`, and the form body is `FormGrant`. The SDK
      // method has one parameter for each body.
      const ops: Op[] = [
        { method: 'post', path: '/token', bodies: { [JSON_TYPE]: model('Grant'), [FORM_TYPE]: model('FormGrant') } },
      ];
      const models = { Grant: [], FormGrant: [], Token: ['access_token', 'token_type'] };
      const spec = specOf(ops, models);
      // Before: {"Grant":"Grant","Token":"Token"}.
      const own = surfaceOf([{ params: ['Grant', 'FormGrant'] }], models);
      expect(namesOf(own, spec, manifestOf(ops))).toEqual(identity(['Grant', 'FormGrant', 'Token']));
      // The existing SDK has its own names for the two bodies.
      // Before: {"Grant":"GrantOptions","Token":"Token"}.
      const renamed = surfaceOf([{ params: ['GrantOptions', 'FormGrantOptions'] }], {
        GrantOptions: [],
        FormGrantOptions: [],
        Token: models.Token,
      });
      expect(namesOf(renamed, spec, manifestOf(ops))).toEqual({
        FormGrant: 'FormGrantOptions',
        Grant: 'GrantOptions',
        Token: 'Token',
      });
    });

    it('gives a model with one field the SDK type of its name', () => {
      // Before: {"CodeGrant":"CodeGrant"}.
      const models = { BaseGrant: ['tenant'], CodeGrant: ['client_id', 'code'] };
      expect(namesOf(surfaceOf([], models), specOf([], models))).toEqual(identity(['BaseGrant', 'CodeGrant']));
    });
  });

  describe('a match on the exact name needs no number of fields', () => {
    const FIELDS = ['a', 'b', 'c'];

    it.each([0, 1, 2, 3].flatMap((inModel) => [0, 1, 2, 3].map((inSdk) => ({ inModel, inSdk }))))(
      'a model with $inModel field(s) takes the SDK type of its name with $inSdk field(s)',
      ({ inModel, inSdk }) => {
        // Before: an entry only with two fields or more in the two.
        const spec = specOf([], { Thing: FIELDS.slice(0, inModel) });
        const surface = surfaceOf([], { Thing: FIELDS.slice(0, inSdk) });
        for (const options of [undefined, { strictModelMatch: true }]) {
          expect(namesOf(surface, spec, undefined, options)).toEqual({ Thing: 'Thing' });
        }
        expect(buildOverlayLookup(surface, undefined, spec, nodeHints).fileBySymbol.get('Thing')).toBe('src/Thing.ts');
      },
    );

    it('keeps a model below its name when its SDK type has one field and a second SDK type has its fields', () => {
      // The existing SDK has `Profile { id }`, and a type `LegacyProfile`
      // with the three fields of the model. Before: {"Profile":"LegacyProfile"}.
      // The emitter then wrote the model into the file of `LegacyProfile`.
      const spec = specOf([], { Profile: ['id', 'email', 'name'] });
      const types = { Profile: ['id'], LegacyProfile: ['id', 'email', 'name'] };
      for (const inOrder of [types, reversed(types)]) {
        const lookup = buildOverlayLookup(surfaceOf([], inOrder), undefined, spec, nodeHints);
        expect(entries(lookup.modelNameByIR)).toEqual({ Profile: 'Profile' });
        expect(lookup.fileBySymbol.get('Profile')).toBe('src/Profile.ts');
      }
      // The same for an SDK type with no field.
      expect(namesOf(surfaceOf([], { ...types, Profile: [] }), spec)).toEqual({ Profile: 'Profile' });
    });

    it('keeps the SDK type of a model with one field from a second model that fits it', () => {
      // `Small` has one field, and the SDK type `Small` has three: the
      // fields of `Big`. Before, `Big` took `Small`, and the check of the
      // names gave it back to `Small`: {"Small":"Small"}. `Big` got no
      // second type. Now `Small` has its type first, and `Big` takes the
      // next SDK type that fits it, as it does when `Small` has two fields.
      const types = { Small: ['a', 'b', 'c'], Other: ['a', 'b', 'c', 'd'] };
      for (const models of [
        { Small: ['a'], Big: ['a', 'b', 'c'] },
        { Big: ['a', 'b', 'c'], Small: ['a'] },
      ]) {
        expect(namesOf(surfaceOf([], types), specOf([], models))).toEqual({ Big: 'Other', Small: 'Small' });
      }
      // The neighbor with two fields, as before.
      expect(namesOf(surfaceOf([], types), specOf([], { Small: ['a', 'b'], Big: ['a', 'b', 'c'] }))).toEqual({
        Big: 'Other',
        Small: 'Small',
      });
      // With no second type, `Big` keeps its own name, as before.
      expect(
        namesOf(surfaceOf([], { Small: types.Small }), specOf([], { Small: ['a'], Big: ['a', 'b', 'c'] })),
      ).toEqual({ Small: 'Small' });
    });

    it('keeps the SDK type of a model that the run does not write, when that model has one field', () => {
      // A public-client run does not write `AdminNote { note }`. The SDK
      // type `AdminNote` has three fields: the fields of `PublicNote`.
      // Before: {"PublicNote":"AdminNote"}. A model that the run does not
      // write takes part in the match, and now with any number of fields.
      const spec = specOf([], { AdminNote: ['note'], PublicNote: ['note', 'author', 'created_at'] });
      const surface = surfaceOf([], { AdminNote: ['note', 'author', 'created_at'] });
      const written = writtenOf(spec, ['PublicNote']);
      expect(namesOf(surface, spec, undefined, { written })).toEqual({});
      expect(namesOf(surface, spec, undefined, { written, omittedFields: ['client_secret'] })).toEqual({});
      // A full run writes the two, and `AdminNote` has its name, as before.
      expect(namesOf(surface, spec)).toEqual({ AdminNote: 'AdminNote' });
    });

    it('gives the entry of its own name to a small model before a second model takes that name as a derived name', () => {
      // `PingResponse` is a derived name of `Ping`. The model `PingResponse`
      // has one field. Before, a run that does not write `PingResponse`
      // gave its type to `Ping`: {"Ping":"PingResponse"}.
      const spec = specOf([], { Ping: ['a', 'b'], PingResponse: ['ok'] });
      const surface = surfaceOf([], { PingResponse: ['a', 'b'] });
      expect(namesOf(surface, spec, undefined, { written: writtenOf(spec, ['Ping']) })).toEqual({});
      // A full run, as before: the check of the names gave the type to its owner.
      expect(namesOf(surface, spec)).toEqual({ PingResponse: 'PingResponse' });
    });

    it('gives the type of an operation before the type of the name, as before', () => {
      // The SDK method takes `GrantOptions`, and the SDK has a type `Grant` too.
      const ops: Op[] = [{ method: 'post', path: '/token', bodies: { [JSON_TYPE]: model('Grant') } }];
      for (const fields of [[], ['code'], ['client_id', 'code']]) {
        const surface = surfaceOf([{ params: ['GrantOptions'] }], { Grant: fields, GrantOptions: fields });
        const spec = specOf(ops, { Grant: fields });
        expect(namesOf(surface, spec, manifestOf(ops))).toEqual({ Grant: 'GrantOptions' });
      }
    });

    it('reads the interfaces of the SDK only: a type alias and an enum with the name give no entry, as before', () => {
      const surface: ApiSurface = {
        ...surfaceOf([], {}),
        typeAliases: { Grant: { name: 'Grant', value: 'CodeGrant | PasswordGrant' } },
        enums: { Status: { name: 'Status', members: { A: 'a' } } },
      };
      expect(namesOf(surface, specOf([], { Grant: [], Status: ['value'] }))).toEqual({});
    });

    it('gives one SDK type to one model: a small model keeps the type of its name from two operations', () => {
      // Two operations of the SDK take `Tiny`. The model `Tiny` has one field.
      const ops: Op[] = [
        { method: 'post', path: '/a', bodies: { [JSON_TYPE]: model('Other') } },
        { method: 'post', path: '/b', bodies: { [JSON_TYPE]: model('Tiny') } },
      ];
      const models = { Other: ['a'], Tiny: ['a'] };
      const surface = surfaceOf([{ params: ['Tiny'] }, { params: ['Tiny'] }], { Tiny: ['a'] });
      for (const inOrder of [ops, [...ops].reverse()]) {
        for (const names of [models, reversed(models)]) {
          expect(namesOf(surface, specOf(inOrder, names), manifestOf(inOrder))).toEqual({ Tiny: 'Tiny' });
        }
      }
    });
  });

  describe('the limit of two fields stays where a match can be false', () => {
    it('gives no SDK type with another name to a model by one field or by two fields', () => {
      // The match on the fields needs three fields in common.
      expect(namesOf(surfaceOf([], { Toggle: ['enabled'] }), specOf([], { Flag: ['enabled'] }))).toEqual({});
      expect(namesOf(surfaceOf([], { Couple: ['a', 'b'] }), specOf([], { Pair: ['a', 'b'] }))).toEqual({});
      // A union and an SDK type with no field have no field in common.
      expect(namesOf(surfaceOf([], { GrantOptions: [] }), specOf([], { Grant: [] }))).toEqual({});
    });

    it('gives no SDK type with a derived name to a model with one field', () => {
      // `ValidateApiKey { value }` is a request body. In the SDK,
      // `ValidateApiKeyResponse` is the response of that operation. A
      // derived name is a guess, and one field does not support it.
      const spec = specOf([], { ValidateApiKey: ['value'] });
      const surface = surfaceOf([], { ValidateApiKeyResponse: ['agent_registration_id', 'api_key'] });
      expect(namesOf(surface, spec)).toEqual({});
      // The same for an SDK type with one field.
      expect(namesOf(surfaceOf([], { PongResponse: ['x'] }), specOf([], { Pong: ['a', 'b'] }))).toEqual({});
      expect(namesOf(surfaceOf([], { PingResponse: ['ok'] }), specOf([], { Ping: ['ok'] }))).toEqual({});
    });

    it('gives an SDK type with a derived name to a model with two fields, as before', () => {
      expect(namesOf(surfaceOf([], { PongResponse: ['x', 'y'] }), specOf([], { Pong: ['a', 'b'] }))).toEqual({
        Pong: 'PongResponse',
      });
    });

    it('gives the exact name before a derived name when the SDK type of the exact name has no field', () => {
      // Before: {"Pong":"PongResponse"}. No match read the SDK type `Pong`.
      const surface = surfaceOf([], { Pong: [], PongResponse: ['x', 'y'] });
      expect(namesOf(surface, specOf([], { Pong: ['a', 'b'] }))).toEqual({ Pong: 'Pong' });
    });
  });

  describe('each request body of an operation', () => {
    const twoBodies = (first: string, second: string): Op[] => [
      { method: 'post', path: '/token', bodies: { [JSON_TYPE]: model(first), [FORM_TYPE]: model(second) } },
    ];
    const inEachMediaOrder = (ops: Op[]): Op[][] => [ops, ops.map((op) => ({ ...op, bodies: reversed(op.bodies!) }))];

    describe('the SDK of the spec itself', () => {
      it.each([
        { label: 'two unions', models: { Grant: [], FormGrant: [] } },
        { label: 'two models with one field', models: { Grant: ['code'], FormGrant: ['code'] } },
        {
          label: 'two models with the same fields',
          models: { Grant: ['client_id', 'code', 'scope'], FormGrant: ['client_id', 'code', 'scope'] },
        },
        {
          label: 'two models with other fields',
          models: { Grant: ['client_id', 'code'], FormGrant: ['username', 'password'] },
        },
      ])('gives each body its own name, in each order of the parameters: $label', ({ models }) => {
        for (const ops of inEachMediaOrder(twoBodies('Grant', 'FormGrant'))) {
          for (const params of [
            ['Grant', 'FormGrant'],
            ['FormGrant', 'Grant'],
          ]) {
            for (const inOrder of [models, reversed(models)]) {
              const spec = specOf(ops, inOrder);
              const surface = surfaceOf([{ params }], inOrder);
              expect(namesOf(surface, spec, manifestOf(ops)), params.join()).toEqual(identity(['Grant', 'FormGrant']));
              expect(namesOf(surface, spec), params.join()).toEqual(identity(['Grant', 'FormGrant']));
            }
          }
        }
      });

      it('gives the body its own name when a parameter that is no body comes first', () => {
        // `create(options: RequestOptions, body: CreateUser)`. Before:
        // {"CreateUser":"RequestOptions"}: the first SDK type of the parameters.
        const ops: Op[] = [{ method: 'post', path: '/users', bodies: { [JSON_TYPE]: model('CreateUser') } }];
        const models = { CreateUser: ['email', 'name'] };
        const surface = surfaceOf([{ params: ['RequestOptions', 'CreateUser'] }], {
          ...models,
          RequestOptions: ['timeout', 'retries'],
        });
        expect(namesOf(surface, specOf(ops, models), manifestOf(ops))).toEqual({ CreateUser: 'CreateUser' });
      });
    });

    describe('an SDK with other names', () => {
      it('pairs two bodies with no field and two types with no field in the order of the parameters', () => {
        const ops = twoBodies('Grant', 'FormGrant');
        const spec = specOf(ops, { Grant: [], FormGrant: [] });
        const surface = surfaceOf([{ params: ['GrantOptions', 'FormGrantOptions'] }], {
          GrantOptions: [],
          FormGrantOptions: [],
        });
        expect(namesOf(surface, spec, manifestOf(ops))).toEqual({
          FormGrant: 'FormGrantOptions',
          Grant: 'GrantOptions',
        });
        // The body of `requestBody` is the first body, in each order of the media types.
        const [, formFirst] = inEachMediaOrder(ops);
        expect(namesOf(surface, specOf(formFirst, { Grant: [], FormGrant: [] }), manifestOf(formFirst))).toEqual({
          FormGrant: 'FormGrantOptions',
          Grant: 'GrantOptions',
        });
      });

      it('pairs two bodies and two types by their fields, in each order of the parameters', () => {
        // The two bodies of one operation have almost the same fields.
        const models = { Grant: ['client_id', 'code', 'state'], FormGrant: ['client_id', 'code', 'redirect'] };
        const types = {
          GrantOptions: ['clientId', 'code', 'state'],
          FormGrantOptions: ['clientId', 'code', 'redirect'],
        };
        for (const ops of inEachMediaOrder(twoBodies('Grant', 'FormGrant'))) {
          for (const params of [
            ['GrantOptions', 'FormGrantOptions'],
            ['FormGrantOptions', 'GrantOptions'],
          ]) {
            // Before: `Grant` took the first type of the parameters, and `FormGrant` had no entry.
            expect(
              namesOf(surfaceOf([{ params }], types), specOf(ops, models), manifestOf(ops)),
              params.join(),
            ).toEqual({
              FormGrant: 'FormGrantOptions',
              Grant: 'GrantOptions',
            });
          }
        }
      });

      it('gives the one type of the parameters to the body that fits it best', () => {
        // The SDK method takes one type, with the fields of the form body.
        // Before: {"Grant":"FormOptions"}. One type goes to one model, and
        // to the model that fits it best.
        const ops = twoBodies('Grant', 'FormGrant');
        const models = { Grant: ['client_id', 'code', 'state'], FormGrant: ['client_id', 'code', 'redirect'] };
        const surface = surfaceOf([{ params: ['FormOptions'] }], { FormOptions: ['clientId', 'code', 'redirect'] });
        expect(namesOf(surface, specOf(ops, models), manifestOf(ops))).toEqual({ FormGrant: 'FormOptions' });
        // Equal fits go to the first body: the body of `requestBody`.
        const same = { Grant: ['client_id', 'code'], FormGrant: ['client_id', 'code'] };
        expect(namesOf(surface, specOf(ops, same), manifestOf(ops))).toEqual({ Grant: 'FormOptions' });
        expect(namesOf(surface, specOf(ops, reversed(same)), manifestOf(ops))).toEqual({ Grant: 'FormOptions' });
      });

      it('gives the first type to the body of requestBody when no body fits a type, as before', () => {
        // The SDK names each field in its own way. The first body does not
        // need a score. The second body gets no type from the operation.
        const ops = twoBodies('Grant', 'FormGrant');
        const models = { Grant: ['client_id', 'code'], FormGrant: ['username', 'password'] };
        const surface = surfaceOf([{ params: ['GrantOptions', 'FormGrantOptions'] }], {
          GrantOptions: ['id', 'authCode'],
          FormGrantOptions: ['user', 'secret'],
        });
        expect(namesOf(surface, specOf(ops, models), manifestOf(ops))).toEqual({ Grant: 'GrantOptions' });
      });

      it('does not give a parameter that is no body to the body of a second media type', () => {
        // `exchange(body: GrantOptions, options: RequestOptions)`.
        const ops = twoBodies('Grant', 'FormGrant');
        const types = { GrantOptions: [], RequestOptions: ['timeout', 'retries'] };
        const surface = surfaceOf([{ params: ['GrantOptions', 'RequestOptions'] }], types);
        // A union has no field, and `RequestOptions` has fields.
        expect(namesOf(surface, specOf(ops, { Grant: [], FormGrant: [] }), manifestOf(ops))).toEqual({
          Grant: 'GrantOptions',
        });
        // A body with fields has no field in common with it.
        const withFields = { Grant: ['client_id', 'code'], FormGrant: ['client_id', 'code', 'redirect'] };
        const typed = surfaceOf([{ params: ['GrantOptions', 'RequestOptions'] }], {
          ...types,
          GrantOptions: ['clientId', 'code'],
        });
        expect(namesOf(typed, specOf(ops, withFields), manifestOf(ops))).toEqual({ Grant: 'GrantOptions' });
      });

      it('gives the second body no type when the method has one parameter and the first body fits it best', () => {
        // The SDK has no parameter for the form body. `FormGrant` then has
        // its match as each model has: on its name, or on its fields.
        const ops = twoBodies('Grant', 'FormGrant');
        const models = { Grant: ['client_id', 'code', 'state'], FormGrant: ['client_id', 'code', 'redirect', 'nonce'] };
        const types = { GrantOptions: ['clientId', 'code', 'state'] };
        expect(namesOf(surfaceOf([{ params: ['GrantOptions'] }], types), specOf(ops, models), manifestOf(ops))).toEqual(
          {
            Grant: 'GrantOptions',
          },
        );
        const withForm = { ...types, FormParams: ['clientId', 'code', 'redirect', 'nonce'] };
        expect(
          namesOf(surfaceOf([{ params: ['GrantOptions'] }], withForm), specOf(ops, models), manifestOf(ops)),
        ).toEqual({ FormGrant: 'FormParams', Grant: 'GrantOptions' });
      });

      it('pairs three bodies and three types, the best fit first', () => {
        const ops: Op[] = [
          {
            method: 'post',
            path: '/token',
            bodies: { [JSON_TYPE]: model('Json'), [FORM_TYPE]: model('Form'), [XML_TYPE]: model('Xml') },
          },
        ];
        const models = { Json: ['a', 'b', 'c'], Form: ['a', 'b', 'd'], Xml: ['a', 'e', 'f'] };
        const types = { XmlOptions: ['a', 'e', 'f'], FormOptions: ['a', 'b', 'd'], JsonOptions: ['a', 'b', 'c'] };
        for (const params of [
          ['JsonOptions', 'FormOptions', 'XmlOptions'],
          ['XmlOptions', 'FormOptions', 'JsonOptions'],
          ['FormOptions', 'XmlOptions', 'JsonOptions'],
        ]) {
          expect(namesOf(surfaceOf([{ params }], types), specOf(ops, models), manifestOf(ops)), params.join()).toEqual({
            Form: 'FormOptions',
            Json: 'JsonOptions',
            Xml: 'XmlOptions',
          });
        }
      });
    });

    describe('a body that only requestBodyContents holds', () => {
      // The parser does not read `application/xml` as `requestBody`.
      const ops: Op[] = [{ method: 'post', path: '/token', bodies: { [XML_TYPE]: model('Grant') } }];
      const models = { Grant: ['client_id', 'code', 'grant_type'] };

      it('takes the type of the parameter that fits it', () => {
        // Before: {}. One field in common is a fit, and no match on the
        // fields has a result with one field: the operation is the evidence.
        const surface = surfaceOf([{ params: ['GrantOptions'] }], { GrantOptions: ['clientId', 'authCode', 'type'] });
        expect(namesOf(surface, specOf(ops, models), manifestOf(ops))).toEqual({ Grant: 'GrantOptions' });
        expect(namesOf(surface, specOf(ops, models))).toEqual({});
      });

      it('takes the type of its own name', () => {
        const surface = surfaceOf([{ params: ['RequestOptions', 'Grant'] }], { Grant: [], RequestOptions: [] });
        expect(namesOf(surface, specOf(ops, { Grant: [] }), manifestOf(ops))).toEqual({ Grant: 'Grant' });
      });

      it('takes no type that does not fit it', () => {
        // No emitter of today writes a parameter for such a body. Thus the
        // first SDK type of the parameters is not evidence for it.
        const surface = surfaceOf([{ params: ['RequestOptions'] }], { RequestOptions: ['timeout', 'retries'] });
        expect(namesOf(surface, specOf(ops, models), manifestOf(ops))).toEqual({});
        expect(namesOf(surface, specOf(ops, { Grant: [] }), manifestOf(ops))).toEqual({});
      });

      it('takes a type with no field when it is a union', () => {
        const surface = surfaceOf([{ params: ['GrantOptions'] }], { GrantOptions: [] });
        expect(namesOf(surface, specOf(ops, { Grant: [] }), manifestOf(ops))).toEqual({ Grant: 'GrantOptions' });
      });
    });

    describe('the neighbors', () => {
      it('reads a body below a nullable wrapper, in each media type', () => {
        const ops: Op[] = [
          {
            method: 'post',
            path: '/token',
            bodies: { [JSON_TYPE]: nullable(model('Grant')), [FORM_TYPE]: nullable(model('FormGrant')) },
          },
        ];
        const surface = surfaceOf([{ params: ['GrantOptions', 'FormGrantOptions'] }], {
          GrantOptions: [],
          FormGrantOptions: [],
        });
        expect(namesOf(surface, specOf(ops, { Grant: [], FormGrant: [] }), manifestOf(ops))).toEqual({
          FormGrant: 'FormGrantOptions',
          Grant: 'GrantOptions',
        });
      });

      it('gives one entry to a model that two media types send, as before', () => {
        const ops = twoBodies('Grant', 'Grant');
        const surface = surfaceOf([{ params: ['GrantOptions', 'RequestOptions'] }], {
          GrantOptions: [],
          RequestOptions: [],
        });
        expect(namesOf(surface, specOf(ops, { Grant: [] }), manifestOf(ops))).toEqual({ Grant: 'GrantOptions' });
      });

      it('reads no body that is not a model, as before', () => {
        const ops: Op[] = [
          {
            method: 'post',
            path: '/token',
            bodies: { [JSON_TYPE]: { kind: 'array', items: model('Grant') }, [FORM_TYPE]: str },
          },
        ];
        const surface = surfaceOf([{ params: ['GrantOptions'] }], { GrantOptions: [] });
        expect(namesOf(surface, specOf(ops, { Grant: [] }), manifestOf(ops))).toEqual({});
      });

      it('leaves the type that a body has from an earlier operation, and gives the next type to the other body', () => {
        // `POST /form` gives `FormOptions` to `FormGrant`. `POST /token`
        // sends the two bodies, and its method takes the two types. Before:
        // `Grant` took `FormOptions` too, the first type, and the check of
        // the names left it with one of the two models.
        const ops: Op[] = [
          { method: 'post', path: '/form', bodies: { [FORM_TYPE]: model('FormGrant') } },
          ...twoBodies('Grant', 'FormGrant'),
        ];
        const models = { Grant: ['client_id', 'code'], FormGrant: ['client_id', 'code'] };
        const surface = surfaceOf([{ params: ['FormOptions'] }, { params: ['FormOptions', 'JsonOptions'] }], {
          FormOptions: ['clientId', 'code'],
          JsonOptions: ['clientId', 'code'],
        });
        expect(namesOf(surface, specOf(ops, models), manifestOf(ops))).toEqual({
          FormGrant: 'FormOptions',
          Grant: 'JsonOptions',
        });
      });

      it('gives a body the type of its own name when a second body has that type from an earlier operation', () => {
        // The method of `POST /form` takes `Grant` for the form body. The
        // method of `POST /token` takes `Grant` and `FormGrant`. The name is
        // the evidence: `Grant` takes `Grant`, and the check of the names
        // leaves that type with the model of that name. The two models do
        // not change places.
        const ops: Op[] = [
          { method: 'post', path: '/form', bodies: { [FORM_TYPE]: model('FormGrant') } },
          ...twoBodies('Grant', 'FormGrant'),
        ];
        for (const fields of [[], ['client_id', 'code']]) {
          const models = { Grant: fields, FormGrant: fields };
          const surface = surfaceOf([{ params: ['Grant'] }, { params: ['Grant', 'FormGrant'] }], models);
          for (const inOrder of [models, reversed(models)]) {
            const names = namesOf(surface, specOf(ops, inOrder), manifestOf(ops));
            expect(names).toEqual({ Grant: 'Grant' });
          }
        }
      });

      it('gives the body of requestBody no later parameter when a second body has the first type', () => {
        // `exchange(form: FormGrant, options: RequestOptions)`. The first
        // type is the type of the form body. The JSON body does not fit
        // `RequestOptions`, so it gets no type from the operation.
        const ops = twoBodies('Grant', 'FormGrant');
        const models = { Grant: ['client_id', 'code'], FormGrant: ['username', 'password'] };
        const surface = surfaceOf([{ params: ['FormGrant', 'RequestOptions'] }], {
          FormGrant: models.FormGrant,
          RequestOptions: ['timeout', 'retries'],
        });
        expect(namesOf(surface, specOf(ops, models), manifestOf(ops))).toEqual({ FormGrant: 'FormGrant' });
      });

      it('keeps one SDK type with one model when two operations give it to the bodies of a second media type', () => {
        // The rule of #830: the model that fits the type best keeps it.
        const ops: Op[] = [
          { method: 'post', path: '/a', bodies: { [JSON_TYPE]: model('A'), [FORM_TYPE]: model('FormA') } },
          { method: 'post', path: '/b', bodies: { [JSON_TYPE]: model('B'), [FORM_TYPE]: model('FormB') } },
        ];
        const models = { A: ['x'], B: ['y'], FormA: ['p', 'q', 'r'], FormB: ['p', 'q'] };
        const surface = surfaceOf([{ params: ['AOptions', 'FormOptions'] }, { params: ['BOptions', 'FormOptions'] }], {
          AOptions: ['x'],
          BOptions: ['y'],
          FormOptions: ['p', 'q'],
        });
        for (const inOrder of [ops, [...ops].reverse()]) {
          const surfaceInOrder = inOrder === ops ? surface : { ...surface, classes: reverseMethods(surface) };
          expect(namesOf(surfaceInOrder, specOf(inOrder, models), manifestOf(inOrder))).toEqual({
            A: 'AOptions',
            B: 'BOptions',
            FormB: 'FormOptions',
          });
        }
      });

      it('does not give a type without an omitted field to a second body that keeps the field', () => {
        const ops = twoBodies('Grant', 'FormGrant');
        const models = { Grant: ['client_id', 'code'], FormGrant: ['client_id', 'client_secret', 'code'] };
        const surface = surfaceOf([{ params: ['WideOptions', 'NarrowOptions'] }], {
          WideOptions: ['clientId', 'code', 'state'],
          NarrowOptions: ['clientId', 'code'],
        });
        const spec = specOf(ops, models);
        // With no option, the fields pair the two bodies and the two types:
        // `Grant` has each field of `NarrowOptions`, and `FormGrant` takes the type that is left.
        expect(namesOf(surface, spec, manifestOf(ops))).toEqual({ FormGrant: 'WideOptions', Grant: 'NarrowOptions' });
        // With the option, `FormGrant` fits no type: each type is without `client_secret`.
        expect(namesOf(surface, spec, manifestOf(ops), { omittedFields: ['client_secret'] })).toEqual({
          Grant: 'NarrowOptions',
        });
        // An SDK type with the field can go to it.
        const withSecret = surfaceOf([{ params: ['PlainOptions', 'SecretOptions'] }], {
          PlainOptions: ['clientId', 'code'],
          SecretOptions: ['clientId', 'clientSecret', 'code'],
        });
        expect(namesOf(withSecret, spec, manifestOf(ops), { omittedFields: ['client_secret'] })).toEqual({
          FormGrant: 'SecretOptions',
          Grant: 'PlainOptions',
        });
      });

      it('gives the body of requestBody the type that fits it best, and not the first type, when the fields select', () => {
        // An operation with two bodies: the fields select for each of them.
        // `Grant` has each field of the second type, and two of the three
        // fields of the first type. Before: {"Grant":"WideOptions"}.
        const ops = twoBodies('Grant', 'FormGrant');
        const models = { Grant: ['client_id', 'code'], FormGrant: ['client_id', 'code', 'state', 'nonce'] };
        const surface = surfaceOf([{ params: ['WideOptions', 'NarrowOptions'] }], {
          WideOptions: ['clientId', 'code', 'state'],
          NarrowOptions: ['clientId', 'code'],
        });
        expect(namesOf(surface, specOf(ops, models), manifestOf(ops))).toEqual({
          FormGrant: 'WideOptions',
          Grant: 'NarrowOptions',
        });
        // An operation with one body does not read the fields, as before.
        const one: Op[] = [{ method: 'post', path: '/token', bodies: { [JSON_TYPE]: model('Grant') } }];
        expect(namesOf(surface, specOf(one, models), manifestOf(one))).toEqual({ Grant: 'WideOptions' });
      });

      it('gives an entry to the bodies that the run writes only', () => {
        const ops = twoBodies('Grant', 'FormGrant');
        const spec = specOf(ops, { Grant: [], FormGrant: [] });
        const surface = surfaceOf([{ params: ['GrantOptions', 'FormGrantOptions'] }], {
          GrantOptions: [],
          FormGrantOptions: [],
        });
        expect(namesOf(surface, spec, manifestOf(ops), { written: writtenOf(spec, ['FormGrant']) })).toEqual({
          FormGrant: 'FormGrantOptions',
        });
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
    const FIELDS = ['a', 'b', 'c', 'd', 'e', 'f'];
    const MEDIA = [JSON_TYPE, FORM_TYPE, XML_TYPE];
    /** Between 0 and 4 fields of the six: a union, a small model, or a model with fields. */
    const someFields = (next: (bound: number) => number): string[] => {
      const pool = [...FIELDS];
      const picked: string[] = [];
      for (let i = next(5); i > 0; i--) picked.push(pool.splice(next(pool.length), 1)[0]);
      return picked;
    };
    const shuffled = <T>(items: T[], next: (bound: number) => number): T[] => {
      const pool = [...items];
      const out: T[] = [];
      while (pool.length > 0) out.push(pool.splice(next(pool.length), 1)[0]);
      return out;
    };
    /** A document with small models, and operations with one, two or three bodies and a response. */
    const documentOf = (seed: number) => {
      const next = random(seed);
      const models: Record<string, string[]> = {};
      const count = 3 + next(5);
      for (let i = 0; i < count; i++) models[`Model${i}`] = someFields(next);
      const names = Object.keys(models);
      const ops: Op[] = [];
      for (let i = 0; i < 1 + next(4); i++) {
        const media = shuffled(MEDIA, next).slice(0, 1 + next(3));
        ops.push({
          method: 'post',
          path: `/p${i}`,
          bodies: Object.fromEntries(media.map((type) => [type, model(names[next(names.length)])])),
          response: next(2) === 0 ? model(names[next(names.length)]) : str,
        });
      }
      return { next, models, names, ops };
    };
    /** The SDK of the spec itself: one type for each model, and a method with a parameter for each body. */
    const ownSdk = (ops: Op[], models: Record<string, string[]>, next: (bound: number) => number): ApiSurface =>
      surfaceOf(
        ops.map((op) => ({
          params: shuffled(
            Object.values(op.bodies!).map((body) => (body as { name: string }).name),
            next,
          ),
          returns: op.response?.kind === 'model' ? op.response.name : 'string',
        })),
        models,
      );

    it('the SDK of the spec itself gives each model the entry of its own name', () => {
      let multiBody = 0;
      let small = 0;
      for (let seed = 1; seed <= 300; seed++) {
        const { next, models, names, ops } = documentOf(seed);
        if (ops.some((op) => new Set(Object.values(op.bodies!).map((b) => (b as { name: string }).name)).size > 1))
          multiBody++;
        if (Object.values(models).some((fields) => fields.length < 2)) small++;
        const spec = specOf(ops, models, ['Status']);
        // The parameters of each method are in a random order.
        const surface = ownSdk(ops, models, next);
        for (const manifest of [manifestOf(ops), undefined]) {
          const row = `seed ${seed}, ${manifest ? 'with the manifest' : 'no manifest'}`;
          expect(namesOf(surface, spec, manifest), row).toEqual(identity(names));
          expect(namesOf(surface, spec, manifest, { strictModelMatch: true }), row).toEqual(identity(names));
          // A run that writes some of the models: each of them has its own name.
          const some = names.filter((_, index) => index % 2 === 0);
          const partial = namesOf(surface, spec, manifest, {
            written: writtenOf(spec, some),
            omittedFields: ['a'],
          });
          expect(partial, row).toEqual(identity(some));
        }
        // The order of the models does not change the result.
        expect(namesOf(surface, specOf(ops, reversed(models), ['Status']), manifestOf(ops)), `seed ${seed}`).toEqual(
          identity(names),
        );
      }
      // The family holds operations with two bodies or more, and models with fewer than two fields.
      expect(multiBody).toBeGreaterThan(100);
      expect(small).toBeGreaterThan(200);
    });

    it('an SDK with other names: one SDK type for one model, and no entry without evidence', () => {
      let onlySecondBody = 0;
      for (let seed = 1; seed <= 300; seed++) {
        const { next, models, names, ops } = documentOf(seed);
        // The SDK names the type of `Model<N>` `Type<N>`, and it has one more type with fields.
        const typeOf = (name: string) => name.replace('Model', 'Type');
        const types: Record<string, string[]> = { RequestOptions: ['timeout', 'retries'] };
        for (const name of names) types[typeOf(name)] = models[name];
        const methods: Method[] = ops.map((op) => ({
          params: [
            ...shuffled(
              Object.values(op.bodies!).map((body) => typeOf((body as { name: string }).name)),
              next,
            ),
            'RequestOptions',
          ],
          returns: op.response?.kind === 'model' ? typeOf(op.response.name) : 'string',
        }));
        const surface = surfaceOf(methods, types);
        const spec = specOf(ops, models, ['Status']);
        const lookup = buildOverlayLookup(surface, manifestOf(ops), spec, nodeHints).modelNameByIR;
        const row = `seed ${seed}`;
        // One SDK type for one model.
        expect(new Set(lookup.values()).size, row).toBe(lookup.size);
        // No model gets the parameter that is no body.
        expect([...lookup.values()], row).not.toContain('RequestOptions');
        // A second build gives the same map.
        expect([...buildOverlayLookup(surface, manifestOf(ops), spec, nodeHints).modelNameByIR]).toEqual([...lookup]);
        // Each entry has evidence: the SDK type is the type of the result
        // or of a parameter of an operation of the model, or the model fits
        // it by three fields or more.
        for (const [name, type] of lookup) {
          /** The operations whose method has `type`, and that have `name` as a body of this kind or as the response. */
          const through = (kind: 'requestBody' | 'another body' | 'response') =>
            ops.some((op, index) => {
              if (kind === 'response') {
                return op.response?.kind === 'model' && op.response.name === name && methods[index].returns === type;
              }
              const read = [JSON_TYPE, FORM_TYPE].find((media) => media in op.bodies!);
              const sent = Object.entries(op.bodies!).some(
                ([media, body]) =>
                  (body as { name: string }).name === name && (media === read) === (kind === 'requestBody'),
              );
              return sent && methods[index].params!.includes(type);
            });
          const common = models[name].filter((field) => types[type].includes(field)).length;
          const before = through('requestBody') || through('response') || common >= 3;
          expect(before || through('another body'), `${row}: ${name} -> ${type}`).toBe(true);
          // Before, such a model had no entry.
          if (!before) onlySecondBody++;
        }
        // Without the manifest, no model with fewer than three fields has an entry.
        const fresh = buildOverlayLookup(surface, undefined, spec, nodeHints).modelNameByIR;
        for (const name of fresh.keys()) expect(models[name].length, `${row}: ${name}`).toBeGreaterThanOrEqual(3);
      }
      // The family holds entries that only the body of a second media type gives.
      expect(onlySecondBody).toBeGreaterThan(100);
    });
  });
});

/** The classes of a surface with the methods `op0` and `op1` in the other order: `op0` gets the types of `op1`. */
function reverseMethods(surface: ApiSurface): ApiSurface['classes'] {
  const tokens = surface.classes.Tokens;
  const [first, second] = [tokens.methods.op0[0], tokens.methods.op1[0]];
  return {
    Tokens: {
      ...tokens,
      methods: { op0: [{ ...second, name: 'op0' }], op1: [{ ...first, name: 'op1' }] },
    },
  };
}
