import { describe, it, expect } from 'vitest';
import { buildOverlayLookup } from '../../src/compat/overlay.js';
import type { ManifestEntry } from '../../src/compat/overlay.js';
import type { ApiSurface } from '../../src/compat/types.js';
import type { ApiSpec, Operation, TypeRef } from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

// Follow-up of #812. One rule and two options of `buildOverlayLookup`. A
// public-client run sets the two options (`buildSdkOverlay`).
//
// One SDK name for one model: an operation match does not look at the names
// that other models have, so two models of the spec can get one SDK name.
// The overlay keeps `modelNameByIR` one to one, in each run. A copy of the
// surface (`GrantPublicClient`) and the model that it copies (`Grant`) match
// the same SDK type. (Before, this rule was the option `distinctModelNames`
// of a public-client run, and a full run did not have it.)
//
// `written`: a public-client run does not write a model of a confidential
// operation. Such a model gets no entry. It still takes part in the match,
// so that it keeps its SDK type from a model of the run with the same fields.
//
// `omittedFields`: a public-client run removes fields from request bodies
// (`publicClientOmitFields`). An SDK type without such a field is the type of
// a request body. The option keeps it from a model that has the field.

const str: TypeRef = { kind: 'primitive', type: 'string' };
const model = (name: string): TypeRef => ({ kind: 'model', name });

interface Op {
  method: string;
  path: string;
  body?: TypeRef;
  response?: TypeRef;
}

/** A spec with one service. `models` gives the field names of each model. */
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

/** One SDK method for each operation of the manifest: `tokens.op<N>(<param type>): <return type>`. */
function surfaceOf(
  methods: { param?: string; returns: string }[],
  interfaces: Record<string, string[]>,
): { surface: ApiSurface; manifest: (ops: Op[]) => ManifestEntry[] } {
  const surface: ApiSurface = {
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
                returnType: m.returns,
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
  const manifest = (ops: Op[]): ManifestEntry[] =>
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
  return { surface, manifest };
}

const entries = (map: Map<string, string>) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)));

/** The name that an emitter writes each model below: its entry, or its IR name. */
const writtenNames = (spec: ApiSpec, map: Map<string, string>) => spec.models.map((m) => map.get(m.name) ?? m.name);

describe('buildOverlayLookup — one SDK name for one model', () => {
  // The SDK has one type, `Grant`, for the body of the two operations. In the
  // spec, the first operation sends `Grant` and the second one sends a copy.
  const grantOps: Op[] = [
    { method: 'post', path: '/token', body: model('Grant'), response: model('Token') },
    { method: 'post', path: '/token/exchange', body: model('GrantCopy'), response: model('Token') },
  ];
  const grantModels = {
    Grant: ['client_id', 'client_secret', 'code'],
    GrantCopy: ['client_id', 'code'],
    Token: ['access_token', 'token_type'],
  };
  const grantSdk = surfaceOf(
    [
      { param: 'Grant', returns: 'Token' },
      { param: 'Grant', returns: 'Token' },
    ],
    { Grant: ['client_id', 'client_secret', 'code'], Token: ['access_token', 'token_type'] },
  );

  it('gives one SDK name to one model with no option', () => {
    const spec = specOf(grantOps, grantModels);
    const lookup = buildOverlayLookup(grantSdk.surface, grantSdk.manifest(grantOps), spec);
    expect(entries(lookup.modelNameByIR)).toEqual({ Grant: 'Grant', Token: 'Token' });
    // An emitter does not write `Grant` and `GrantCopy` below the name `Grant`.
    expect(writtenNames(spec, lookup.modelNameByIR)).toEqual(['Grant', 'GrantCopy', 'Token']);
    expect(lookup.fileBySymbol.has('GrantCopy')).toBe(false);
  });

  it('keeps the name with the model that has it as its IR name', () => {
    const spec = specOf(grantOps, grantModels);
    const lookup = buildOverlayLookup(grantSdk.surface, grantSdk.manifest(grantOps), spec);
    expect(entries(lookup.modelNameByIR)).toEqual({ Grant: 'Grant', Token: 'Token' });
    expect(writtenNames(spec, lookup.modelNameByIR)).toEqual(['Grant', 'GrantCopy', 'Token']);
    // The dropped entry leaves no file for the copy, and the owner keeps its file.
    expect(lookup.fileBySymbol.has('GrantCopy')).toBe(false);
    expect(lookup.fileBySymbol.get('Grant')).toBe('src/Grant.ts');
  });

  it('gives the same result with the operations and the models in the other order', () => {
    const ops = [...grantOps].reverse();
    const spec = specOf(ops, Object.fromEntries(Object.entries(grantModels).reverse()));
    const lookup = buildOverlayLookup(grantSdk.surface, grantSdk.manifest(ops), spec);
    expect(entries(lookup.modelNameByIR)).toEqual({ Grant: 'Grant', Token: 'Token' });
  });

  it('gives the owner the entry of its own name when an operation match kept it from that entry', () => {
    // Only the copy is the body of an operation. The operation match gives
    // `Grant` to the copy, and the exact name match then skips that name.
    const ops: Op[] = [{ method: 'post', path: '/token/exchange', body: model('GrantCopy'), response: model('Token') }];
    const interfaces = { Grant: ['client_id', 'client_secret', 'code'], Token: ['access_token', 'token_type'] };
    const { surface, manifest } = surfaceOf([{ param: 'Grant', returns: 'Token' }], interfaces);
    const spec = specOf(ops, grantModels);

    // Before, the entry was `GrantCopy -> Grant`, and an emitter wrote the two
    // models below `Grant`.
    const lookup = buildOverlayLookup(surface, manifest(ops), spec);
    expect(entries(lookup.modelNameByIR)).toEqual({ Grant: 'Grant', Token: 'Token' });
    expect(writtenNames(spec, lookup.modelNameByIR)).toEqual(['Grant', 'GrantCopy', 'Token']);
    expect(lookup.fileBySymbol.get('Grant')).toBe('src/Grant.ts');
    expect(lookup.fileBySymbol.has('GrantCopy')).toBe(false);
  });

  it('keeps the SDK name with the model that fits it best when none of the two models has that name', () => {
    // The SDK has one type, `GrantOptions`, for two bodies of the spec. Its
    // one field is the field of `GrantAll`.
    const ops: Op[] = [
      { method: 'post', path: '/token', body: model('GrantAll'), response: model('Token') },
      { method: 'post', path: '/token/exchange', body: model('GrantPublic'), response: model('Token') },
    ];
    const models = { GrantAll: ['client_id'], GrantPublic: ['code'], Token: ['access_token', 'token_type'] };
    const { surface, manifest } = surfaceOf(
      [
        { param: 'GrantOptions', returns: 'Token' },
        { param: 'GrantOptions', returns: 'Token' },
      ],
      { GrantOptions: ['client_id'], Token: ['access_token', 'token_type'] },
    );

    for (const order of [ops, [...ops].reverse()]) {
      const spec = specOf(order, models);
      const lookup = buildOverlayLookup(surface, manifest(order), spec);
      // The order of the operations does not select one of the two: the fields do.
      expect(entries(lookup.modelNameByIR)).toEqual({ GrantAll: 'GrantOptions', Token: 'Token' });
      expect(writtenNames(spec, lookup.modelNameByIR)).toEqual(['GrantOptions', 'GrantPublic', 'Token']);
      expect(lookup.fileBySymbol.get('GrantAll')).toBe('src/GrantOptions.ts');
      expect(lookup.fileBySymbol.has('GrantPublic')).toBe(false);
    }
  });

  it('keeps an entry that gives a model the IR name of a model with another SDK name', () => {
    // The SDK names the response `GrantResult` and the body `Grant`. The spec
    // names the response `Grant` and the body `GrantCopy`. No name is shared.
    const ops: Op[] = [{ method: 'post', path: '/token', body: model('GrantCopy'), response: model('Grant') }];
    const models = { Grant: ['client_id', 'client_secret', 'code'], GrantCopy: ['client_id', 'code'] };
    const { surface, manifest } = surfaceOf([{ param: 'Grant', returns: 'GrantResult' }], {
      Grant: ['client_id', 'code'],
      GrantResult: ['client_id', 'client_secret', 'code'],
    });
    const spec = specOf(ops, models);
    const lookup = buildOverlayLookup(surface, manifest(ops), spec);
    expect(entries(lookup.modelNameByIR)).toEqual({ Grant: 'GrantResult', GrantCopy: 'Grant' });
    expect(writtenNames(spec, lookup.modelNameByIR)).toEqual(['GrantResult', 'Grant']);
  });

  it('checks again after a dropped entry frees a name that a third entry points at', () => {
    // `A` gets the name `B`, and `B` keeps its name: the entry of `A` is
    // dropped. `A` then has its own name again, and `C` points at that name.
    const ops: Op[] = [
      { method: 'post', path: '/a', body: model('A'), response: str },
      { method: 'post', path: '/c', body: model('C'), response: str },
    ];
    const models = { A: ['one'], B: ['two'], C: ['three'] };
    const { surface, manifest } = surfaceOf(
      [
        { param: 'B', returns: 'string' },
        { param: 'A', returns: 'string' },
      ],
      { A: ['one'], B: ['two'] },
    );
    const spec = specOf(ops, models);
    // Before, the entries were `A -> B` and `C -> A`: two models below `B`.
    const lookup = buildOverlayLookup(surface, manifest(ops), spec);
    expect(entries(lookup.modelNameByIR)).toEqual({ A: 'A', B: 'B' });
    expect(writtenNames(spec, lookup.modelNameByIR)).toEqual(['A', 'B', 'C']);
  });

  it('does not give a model the name of an enum of the spec', () => {
    const ops: Op[] = [{ method: 'post', path: '/status', body: model('StatusInfo'), response: str }];
    const { surface, manifest } = surfaceOf([{ param: 'Status', returns: 'string' }], { Status: ['state', 'since'] });
    const spec = specOf(ops, { StatusInfo: ['state', 'since'] }, ['Status']);
    // Before, the entry was `StatusInfo -> Status`: a model below the name of the enum.
    const lookup = buildOverlayLookup(surface, manifest(ops), spec);
    // The enum keeps the name, and it gets no entry: the map holds models only.
    expect(entries(lookup.modelNameByIR)).toEqual({});
  });

  it('stops when a model and an enum of the spec have one IR name', () => {
    const spec = specOf([], { Status: ['state', 'since'] }, ['Status']);
    const { surface } = surfaceOf([], { Status: ['state', 'since'] });
    const lookup = buildOverlayLookup(surface, undefined, spec);
    expect(entries(lookup.modelNameByIR)).toEqual({ Status: 'Status' });
  });

  it('changes no entry when each model has a name of its own', () => {
    // An operation match, an exact name, a derived name and a match on the fields.
    const ops: Op[] = [{ method: 'post', path: '/token', body: model('TokenRequest'), response: model('Token') }];
    const models = {
      TokenRequest: ['alpha', 'beta'],
      Token: ['access_token', 'token_type'],
      Pet: ['id', 'name'],
      Owner: ['id', 'email'],
      Session: ['one', 'two', 'three'],
    };
    const { surface, manifest } = surfaceOf([{ param: 'TokenOptions', returns: 'Token' }], {
      TokenOptions: ['alpha', 'beta'],
      Token: ['access_token', 'token_type'],
      Pet: ['id', 'name'],
      OwnerResponse: ['id', 'email'],
      AuthSession: ['one', 'two', 'three'],
    });
    const spec = specOf(ops, models);
    const lookup = buildOverlayLookup(surface, manifest(ops), spec);
    expect(entries(lookup.modelNameByIR)).toEqual({
      Owner: 'OwnerResponse',
      Pet: 'Pet',
      Session: 'AuthSession',
      Token: 'Token',
      TokenRequest: 'TokenOptions',
    });
    // The maps of before, entry for entry: the check of the names changes nothing here.
    expect([...lookup.modelNameByIR]).toEqual([
      ['Token', 'Token'],
      ['TokenRequest', 'TokenOptions'],
      ['Pet', 'Pet'],
      ['Owner', 'OwnerResponse'],
      ['Session', 'AuthSession'],
    ]);
    expect([...lookup.fileBySymbol]).toEqual([
      ['TokenOptions', 'src/TokenOptions.ts'],
      ['Token', 'src/Token.ts'],
      ['Pet', 'src/Pet.ts'],
      ['OwnerResponse', 'src/OwnerResponse.ts'],
      ['AuthSession', 'src/AuthSession.ts'],
      ['TokenRequest', 'src/TokenOptions.ts'],
      ['Owner', 'src/OwnerResponse.ts'],
      ['Session', 'src/AuthSession.ts'],
    ]);
    expect([...lookup.methodByOperation.keys()]).toEqual(['POST /token']);
  });

  it('gives each model a name of its own for each of these maps', () => {
    // The rule as one statement: after the call, no two models are written
    // below one name. Each row is the documents of the tests above.
    const rows: { ops: Op[]; models: Record<string, string[]>; sdk: ReturnType<typeof surfaceOf> }[] = [
      { ops: grantOps, models: grantModels, sdk: grantSdk },
      {
        ops: [
          { method: 'post', path: '/a', body: model('A'), response: model('B') },
          { method: 'post', path: '/b', body: model('B'), response: model('C') },
          { method: 'post', path: '/c', body: model('C'), response: model('A') },
        ],
        models: { A: ['one', 'two'], B: ['one', 'two'], C: ['one', 'two'], D: ['one', 'two'] },
        sdk: surfaceOf(
          [
            { param: 'B', returns: 'C' },
            { param: 'D', returns: 'D' },
            { param: 'A', returns: 'D' },
          ],
          { A: ['one', 'two'], B: ['one', 'two'], C: ['one', 'two'], D: ['one', 'two'] },
        ),
      },
    ];
    for (const { ops, models, sdk } of rows) {
      const spec = specOf(ops, models);
      const lookup = buildOverlayLookup(sdk.surface, sdk.manifest(ops), spec);
      const names = writtenNames(spec, lookup.modelNameByIR);
      expect(new Set(names).size).toBe(names.length);
      // A second build gives the same map.
      const again = buildOverlayLookup(sdk.surface, sdk.manifest(ops), spec);
      expect([...again.modelNameByIR]).toEqual([...lookup.modelNameByIR]);
    }
  });

  it('reads no spec when the caller gives none', () => {
    const lookup = buildOverlayLookup(grantSdk.surface, undefined, undefined);
    expect(lookup.modelNameByIR.size).toBe(0);
    expect(lookup.fileBySymbol.get('Grant')).toBe('src/Grant.ts');
  });
});

describe('buildOverlayLookup — written', () => {
  // The run writes `User` and `Token`, and it does not write `AdminUser`.
  // `AdminUser` and `User` have the same fields.
  const models = {
    AdminUser: ['id', 'email', 'name'],
    User: ['id', 'email', 'name'],
    Token: ['access_token', 'token_type'],
  };
  const writtenOf = (spec: ApiSpec, names: string[]) => ({
    models: spec.models.filter((m) => names.includes(m.name)),
    enums: spec.enums,
  });
  /** The entries of the models that the run writes, from a build with no option. */
  const plain = (surface: ApiSurface, spec: ApiSpec, names: string[], manifest?: ManifestEntry[]) =>
    Object.fromEntries(
      [...buildOverlayLookup(surface, manifest, spec).modelNameByIR].filter(([name]) => names.includes(name)),
    );

  it('gives an entry to the models that the run writes, and to no other', () => {
    const spec = specOf([], models);
    const { surface } = surfaceOf([], { AdminUser: models.AdminUser, User: models.User, Token: models.Token });
    expect(entries(buildOverlayLookup(surface, undefined, spec).modelNameByIR)).toEqual({
      AdminUser: 'AdminUser',
      Token: 'Token',
      User: 'User',
    });
    const lookup = buildOverlayLookup(surface, undefined, spec, undefined, {
      written: writtenOf(spec, ['User', 'Token']),
    });
    expect(entries(lookup.modelNameByIR)).toEqual({ Token: 'Token', User: 'User' });
    // The SDK type keeps its own file, and the model that the run does not write has no other.
    expect(lookup.fileBySymbol.get('AdminUser')).toBe('src/AdminUser.ts');
  });

  // Each row: the SDK has one type that the model `AdminUser` takes in the
  // full match. The run does not write `AdminUser`. `User` has the same
  // fields, and it must not get that type.
  it.each([
    { how: 'by its name', type: 'AdminUser' },
    { how: 'by a derived name', type: 'AdminUserResponse' },
    { how: 'by its fields', type: 'AdminUserInfo' },
  ])('keeps the SDK type that a model outside the run takes $how from a model of the run', ({ type }) => {
    const spec = specOf([], models);
    const { surface } = surfaceOf([], { [type]: ['id', 'email', 'name'], Token: models.Token });
    const written = writtenOf(spec, ['User', 'Token']);
    expect(buildOverlayLookup(surface, undefined, spec).modelNameByIR.get('AdminUser')).toBe(type);
    // When only the models of the run take part in the match, `User` takes the type.
    const alone = buildOverlayLookup(surface, undefined, { ...spec, models: written.models });
    expect(alone.modelNameByIR.get('User')).toBe(type);

    const lookup = buildOverlayLookup(surface, undefined, spec, undefined, { written });
    expect(entries(lookup.modelNameByIR)).toEqual({ Token: 'Token' });
    expect(lookup.fileBySymbol.has('User')).toBe(false);
    expect(lookup.fileBySymbol.get(type)).toBe(`src/${type}.ts`);
  });

  it('gives each model of the run the entry that it has with no option', () => {
    // The rule as one statement, for each row above and for an operation match.
    const ops: Op[] = [{ method: 'get', path: '/me', response: model('User') }];
    const rows: { spec: ApiSpec; sdk: ReturnType<typeof surfaceOf>; ops: Op[] }[] = [
      { spec: specOf([], models), sdk: surfaceOf([], { AdminUser: models.AdminUser }), ops: [] },
      { spec: specOf([], models), sdk: surfaceOf([], { AdminUserResponse: models.AdminUser }), ops: [] },
      {
        spec: specOf([], models),
        sdk: surfaceOf([], { AdminUserInfo: models.AdminUser, Member: models.User }),
        ops: [],
      },
      // The models in the other order: `User` is the first model that fits the type.
      {
        spec: specOf([], Object.fromEntries(Object.entries(models).reverse())),
        sdk: surfaceOf([], { AdminUserInfo: models.AdminUser }),
        ops: [],
      },
    ];
    for (const { spec, sdk, ops: rowOps } of rows) {
      const names = ['User', 'Token'];
      const manifest = rowOps.length > 0 ? sdk.manifest(rowOps) : undefined;
      const lookup = buildOverlayLookup(sdk.surface, manifest, spec, undefined, { written: writtenOf(spec, names) });
      expect(entries(lookup.modelNameByIR)).toEqual(plain(sdk.surface, spec, names, manifest));
    }
    // The method of the SDK returns `AdminUser` for the operation that returns
    // `User`. A build with no option writes the model `AdminUser`, so `User`
    // does not get that name in it. A run that does not write `AdminUser`
    // has no second model below the name, and `User` gets it, as before.
    const spec = specOf(ops, models);
    const sdk = surfaceOf([{ returns: 'AdminUser' }], { AdminUser: models.AdminUser });
    expect(entries(buildOverlayLookup(sdk.surface, sdk.manifest(ops), spec).modelNameByIR)).toEqual({
      AdminUser: 'AdminUser',
    });
    const lookup = buildOverlayLookup(sdk.surface, sdk.manifest(ops), spec, undefined, {
      written: writtenOf(spec, ['User', 'Token']),
    });
    expect(entries(lookup.modelNameByIR)).toEqual({ User: 'AdminUser' });
  });

  it('reads the types that the run writes for the check of the names', () => {
    // An operation gives `User` the SDK type `AdminUser`. `AdminUser` is a
    // model of the spec. When the run writes it, the name is taken. When the
    // run does not write it, no type of the run has that name.
    const ops: Op[] = [{ method: 'get', path: '/me', response: model('User') }];
    const spec = specOf(ops, { AdminUser: ['id'], User: ['id', 'email', 'name'] });
    const { surface, manifest } = surfaceOf([{ returns: 'AdminUser' }], { AdminUser: ['id'] });
    const whole = buildOverlayLookup(surface, manifest(ops), spec);
    expect(entries(whole.modelNameByIR)).toEqual({ AdminUser: 'AdminUser' });
    const lookup = buildOverlayLookup(surface, manifest(ops), spec, undefined, {
      written: writtenOf(spec, ['User']),
    });
    expect(entries(lookup.modelNameByIR)).toEqual({ User: 'AdminUser' });
  });

  it('changes nothing when the run writes each model of the spec', () => {
    const spec = specOf([], models);
    const { surface } = surfaceOf([], { AdminUserInfo: models.AdminUser, Token: models.Token });
    const before = buildOverlayLookup(surface, undefined, spec);
    const lookup = buildOverlayLookup(surface, undefined, spec, undefined, { written: spec });
    expect([...lookup.modelNameByIR]).toEqual([...before.modelNameByIR]);
    expect([...lookup.fileBySymbol]).toEqual([...before.fileBySymbol]);
  });
});

describe('buildOverlayLookup — omittedFields', () => {
  // `CodeGrant` keeps `client_secret`, and `CodeGrantCopy` is the same model
  // without it. The SDK has one type with the three other fields.
  const grants = {
    CodeGrant: ['client_id', 'client_secret', 'code', 'grant_type'],
    CodeGrantCopy: ['client_id', 'code', 'grant_type'],
  };
  const withoutSecret = { CodeGrantOptions: ['clientId', 'code', 'grantType'] };
  const omittedFields = ['client_secret'];

  it('without the option, gives the SDK type to the model that fits it best', () => {
    // Before, the first model of the document that fits the type took it:
    // `CodeGrant`, with three of its four fields. The copy has each field of
    // the type, so the copy is the better fit, in each order of the spec.
    const { surface } = surfaceOf([], withoutSecret);
    for (const models of [grants, Object.fromEntries(Object.entries(grants).reverse())]) {
      expect(entries(buildOverlayLookup(surface, undefined, specOf([], models)).modelNameByIR)).toEqual({
        CodeGrantCopy: 'CodeGrantOptions',
      });
    }
  });

  it('gives an SDK type without the field to the model without the field, in each order of the spec', () => {
    const { surface } = surfaceOf([], withoutSecret);
    for (const models of [grants, Object.fromEntries(Object.entries(grants).reverse())]) {
      const lookup = buildOverlayLookup(surface, undefined, specOf([], models), undefined, { omittedFields });
      expect(entries(lookup.modelNameByIR)).toEqual({ CodeGrantCopy: 'CodeGrantOptions' });
    }
  });

  it('gives an SDK type that has the field to the model that has the field, as before', () => {
    // The SDK spells the field `clientSecret`: the names are compared as the fields are.
    const { surface } = surfaceOf([], { CodeGrantOptions: ['clientId', 'clientSecret', 'code', 'grantType'] });
    const spec = specOf([], grants);
    const before = buildOverlayLookup(surface, undefined, spec);
    expect(entries(before.modelNameByIR)).toEqual({ CodeGrant: 'CodeGrantOptions' });
    const lookup = buildOverlayLookup(surface, undefined, spec, undefined, { omittedFields });
    expect([...lookup.modelNameByIR]).toEqual([...before.modelNameByIR]);
  });

  it('gives each model its type when the SDK has the two types', () => {
    const { surface } = surfaceOf([], {
      ...withoutSecret,
      CodeGrantResult: ['clientId', 'clientSecret', 'code', 'grantType'],
    });
    const lookup = buildOverlayLookup(surface, undefined, specOf([], grants), undefined, { omittedFields });
    expect(entries(lookup.modelNameByIR)).toEqual({ CodeGrant: 'CodeGrantResult', CodeGrantCopy: 'CodeGrantOptions' });
  });

  it('leaves a match on a name as it is: the SDK type of that name is that model', () => {
    // An exact name, a derived name and an operation match do not read the fields.
    const ops: Op[] = [{ method: 'get', path: '/grant', response: model('Grant') }];
    const spec = specOf(ops, { ...grants, Grant: ['client_secret', 'scope'], Pet: ['client_secret', 'name'] });
    const { surface, manifest } = surfaceOf([{ returns: 'GrantResult' }], {
      CodeGrant: ['client_id', 'code', 'grant_type'],
      GrantResult: ['scope', 'expires'],
      PetResponse: ['name', 'tag'],
    });
    const before = buildOverlayLookup(surface, manifest(ops), spec);
    expect(entries(before.modelNameByIR)).toEqual({ CodeGrant: 'CodeGrant', Grant: 'GrantResult', Pet: 'PetResponse' });
    const lookup = buildOverlayLookup(surface, manifest(ops), spec, undefined, { omittedFields });
    expect([...lookup.modelNameByIR]).toEqual([...before.modelNameByIR]);
  });

  it('changes nothing for a model without an omitted field, and with no name in the option', () => {
    const { surface } = surfaceOf([], { ...withoutSecret, AuthSession: ['one', 'two', 'three'] });
    const spec = specOf([], { ...grants, Session: ['one', 'two', 'three'] });
    const before = buildOverlayLookup(surface, undefined, spec);
    expect([...buildOverlayLookup(surface, undefined, spec, undefined, { omittedFields: [] }).modelNameByIR]).toEqual([
      ...before.modelNameByIR,
    ]);
    const lookup = buildOverlayLookup(surface, undefined, spec, undefined, { omittedFields });
    expect(lookup.modelNameByIR.get('Session')).toBe('AuthSession');
  });
});
