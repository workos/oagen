import { describe, it, expect } from 'vitest';
import {
  applyFieldHintsToCopies,
  modelsAddedTo,
  validateFieldHints,
  type FieldHints,
} from '../../src/ir/field-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';
import type { ApiSpec, Field, Model, TypeRef } from '../../src/ir/types.js';

// Follow-up of #823. The parser read a `fieldHints` entry that names no
// field for no field, and gave no message: a key with a typing error, a field
// name with a typing error, and a key with the name of a public-client copy.
// `validateFieldHints` now stops the run on the first two, and
// `applyFieldHintsToCopies` gives a copy the domain names of its own key.
// These tests give the two functions models that are written by hand.

const STRING: TypeRef = { kind: 'primitive', type: 'string' };
const modelRef = (name: string): TypeRef => ({ kind: 'model', name });
const field = (name: string, more: Partial<Field> = {}): Field => ({ name, type: STRING, required: true, ...more });
const inherited = (name: string, base: string, more: Partial<Field> = {}): Field =>
  field(name, { inheritedFrom: modelRef(base), ...more });
const model = (name: string, fields: Field[], more: Partial<Model> = {}): Model => ({ name, fields, ...more });
const specOf = (models: Model[]): ApiSpec => ({
  name: 'Repro',
  version: '1.0.0',
  baseUrl: '',
  services: [],
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
});

const errorOf = (run: () => void): string => {
  try {
    run();
  } catch (err) {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
  return 'no error';
};
const unknownModel = (name: string): string =>
  `ConfigError: fieldHints: unknown model "${name}". Hint keys must match an IR model name (post-cleanSchemaName/schemaNameTransform).`;
const unknownField = (name: string, of: string, fields: string): string =>
  `ConfigError: fieldHints: unknown field "${name}" for model "${of}". Field keys must match the wire name of a field of the model. ${fields}`;

/** What a model holds for the base relation: its bases, and each field with its domain name and its base. */
const shape = (models: Model[]): Record<string, string> =>
  Object.fromEntries(
    models.map((m) => [
      m.name,
      [
        ...(m.bases ? [`extends ${m.bases.map((b) => (b.kind === 'model' ? b.name : b.kind)).join(' & ')}`] : []),
        ...m.fields.map(
          (f) =>
            f.name +
            (f.domainName ? ` as ${f.domainName}` : '') +
            (f.inheritedFrom?.kind === 'model' ? ` <${f.inheritedFrom.name}>` : ''),
        ),
      ].join(', '),
    ]),
  );

describe('validateFieldHints: the check of the fieldHints of the config', () => {
  const models = [
    model('Connection', [field('id'), field('connection_type')]),
    model('Grant', [], { variants: [modelRef('Connection')], compositionKind: 'oneOf' }),
  ];

  it('passes each entry that names a field of a model', () => {
    expect(errorOf(() => validateFieldHints(models, {}))).toBe('no error');
    expect(errorOf(() => validateFieldHints(models, { Connection: {} }))).toBe('no error');
    expect(errorOf(() => validateFieldHints(models, { Connection: { connection_type: 'type', id: 'key' } }))).toBe(
      'no error',
    );
  });

  it('stops on a key that names no model, with the message of an unknown modelHints key', () => {
    expect(errorOf(() => validateFieldHints(models, { Conection: { connection_type: 'type' } }))).toBe(
      unknownModel('Conection'),
    );
    // The check reads the key first: a key with no entry stops the run too.
    expect(errorOf(() => validateFieldHints(models, { Conection: {} }))).toBe(unknownModel('Conection'));
    // A name in another case names no model.
    expect(errorOf(() => validateFieldHints(models, { connection: { id: 'key' } }))).toBe(unknownModel('connection'));
  });

  it('stops on a field name that the model does not have, and gives the fields of the model', () => {
    expect(errorOf(() => validateFieldHints(models, { Connection: { connection_typ: 'type' } }))).toBe(
      unknownField('connection_typ', 'Connection', 'The model "Connection" has the fields: id, connection_type.'),
    );
    // The name is the wire name, as the document writes it.
    expect(errorOf(() => validateFieldHints(models, { Connection: { connectionType: 'type' } }))).toBe(
      unknownField('connectionType', 'Connection', 'The model "Connection" has the fields: id, connection_type.'),
    );
    expect(errorOf(() => validateFieldHints(models, { Grant: { id: 'key' } }))).toBe(
      unknownField('id', 'Grant', 'The model "Grant" has no field.'),
    );
  });

  it('stops on the first entry that names no field, in the order of the config', () => {
    const hints: FieldHints = { Connection: { id: 'key', nope: 'x', other: 'y' }, Missing: { id: 'key' } };
    expect(errorOf(() => validateFieldHints(models, hints))).toBe(
      unknownField('nope', 'Connection', 'The model "Connection" has the fields: id, connection_type.'),
    );
    expect(errorOf(() => validateFieldHints(models, { Missing: { id: 'key' }, Connection: { nope: 'x' } }))).toBe(
      unknownModel('Missing'),
    );
  });

  it('accepts a key and a field that the record of the parser holds, and that no model has', () => {
    const targets = { GetPetError404: ['message', 'hint'], Connection: ['id', 'connection_type', 'legacy'] };
    // The parser read a hint for the error body before it folded the body.
    expect(errorOf(() => validateFieldHints(models, { GetPetError404: { message: 'detail' } }, targets))).toBe(
      'no error',
    );
    // Without the record, the key names no model.
    expect(errorOf(() => validateFieldHints(models, { GetPetError404: { message: 'detail' } }))).toBe(
      unknownModel('GetPetError404'),
    );
    expect(errorOf(() => validateFieldHints(models, { GetPetError404: { mesage: 'detail' } }, targets))).toBe(
      unknownField('mesage', 'GetPetError404', 'The model "GetPetError404" has the fields: message, hint.'),
    );
    // The fields of the record and the fields of the model are one list.
    expect(errorOf(() => validateFieldHints(models, { Connection: { legacy: 'old' } }, targets))).toBe('no error');
    expect(errorOf(() => validateFieldHints(models, { Connection: { nope: 'x' } }, targets))).toBe(
      unknownField('nope', 'Connection', 'The model "Connection" has the fields: id, connection_type, legacy.'),
    );
    // A property of each object is not a key of the record.
    expect(errorOf(() => validateFieldHints(models, { toString: { id: 'key' } }, targets))).toBe(
      unknownModel('toString'),
    );
  });

  it('reads the names only: a value that gives no domain name gets no message', () => {
    const odd = { Connection: { id: '' }, Grant: null } as unknown as FieldHints;
    expect(errorOf(() => validateFieldHints(models, odd))).toBe('no error');
    // The key of an entry that is no object is checked as each other key.
    expect(errorOf(() => validateFieldHints(models, { Nope: 'x' } as unknown as FieldHints))).toBe(
      unknownModel('Nope'),
    );
  });

  it('throws an Error with the name ConfigError, as validateModelHints does', () => {
    let thrown: unknown;
    try {
      validateFieldHints(models, { Nope: {} });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe('ConfigError');
  });
});

describe('modelsAddedTo: the copies of a run', () => {
  it('gives the models that only the emitted spec holds, in the order of that spec', () => {
    const full = specOf([model('Grant', []), model('Token', [field('access_token')])]);
    const copy = model('GrantPublicClient', []);
    const second = model('GrantPublicClientAllVariants', []);
    const emitted = specOf([full.models[0], second, copy, full.models[1]]);
    expect(modelsAddedTo(full, emitted)).toEqual([second, copy]);
    // A run with no narrow step gives the emitter the full spec itself.
    expect(modelsAddedTo(full, full)).toEqual([]);
    // A model that the full spec holds under the same name is no copy, whatever it holds.
    expect(modelsAddedTo(full, specOf([model('Grant', [field('more')])]))).toEqual([]);
  });
});

describe('applyFieldHintsToCopies: a key with the name of a copy', () => {
  // `CodeGrant` is in a response, so the request body sends a copy with no
  // `client_secret`. The copy shares the field object of `grant_type`.
  const grantType = field('grant_type', { domainName: 'grantType' });
  const codeGrant = model('CodeGrant', [field('client_secret'), grantType]);
  const codeGrantCopy = model('CodeGrantPublicClient', [grantType]);
  const full = specOf([codeGrant]);
  const emitted = specOf([codeGrant, codeGrantCopy]);

  it('gives the copy the domain name of its own key, and leaves the model that it copies', () => {
    const before = JSON.stringify(emitted);
    const result = applyFieldHintsToCopies(full, emitted, { CodeGrantPublicClient: { grant_type: 'kind' } });

    expect(shape(result.models)).toEqual({
      CodeGrant: 'client_secret, grant_type as grantType',
      CodeGrantPublicClient: 'grant_type as kind',
    });
    // The input is not changed: the copy and its model share one field object.
    expect(JSON.stringify(emitted)).toBe(before);
    expect(result.models[0]).toBe(codeGrant);
    expect(result).toEqual({
      ...emitted,
      models: [codeGrant, { ...codeGrantCopy, fields: [{ ...grantType, domainName: 'kind' }] }],
    });
  });

  it('gives a copy with no key of its own the names of the model that it copies', () => {
    for (const hints of [{}, { CodeGrant: { grant_type: 'other' } }, { CodeGrantPublicClient: {} }] as FieldHints[]) {
      // The parser applied the entry for `CodeGrant` before the copy was made.
      expect(applyFieldHintsToCopies(full, emitted, hints)).toBe(emitted);
    }
  });

  it('returns the spec itself when no entry changes a copy', () => {
    const none: FieldHints[] = [
      { CodeGrantPublicClient: { grant_type: 'grantType' } },
      { CodeGrantPublicClient: { grant_type: '' } },
      { CodeGrantPublicClient: { client_secret: 'secret' } },
      { CodeGrantPublicClient: { nope: 'x' } },
      { NopePublicClient: { grant_type: 'kind' } },
      { CodeGrantPublicClient: null } as unknown as FieldHints,
      { CodeGrantPublicClient: 'kind' } as unknown as FieldHints,
    ];
    for (const hints of none) expect(applyFieldHintsToCopies(full, emitted, hints)).toBe(emitted);
    // A full run has no copy.
    expect(applyFieldHintsToCopies(emitted, emitted, { CodeGrantPublicClient: { grant_type: 'kind' } })).toBe(emitted);
  });

  it('does not read a property that each object has as a key or as a field name', () => {
    const odd = specOf([codeGrant, model('toString', [field('constructor')])]);
    // No key `toString`: the function of that name is not an entry.
    expect(applyFieldHintsToCopies(full, odd, {})).toBe(odd);
    // No field name `constructor` below the key.
    expect(applyFieldHintsToCopies(full, odd, { toString: {} } as unknown as FieldHints)).toBe(odd);
  });

  it('does not change a model of the full spec: the parser reads the entry for that model', () => {
    const result = applyFieldHintsToCopies(full, emitted, {
      CodeGrant: { grant_type: 'other', client_secret: 'secret' },
      CodeGrantPublicClient: { grant_type: 'kind' },
    });
    expect(result.models[0]).toBe(codeGrant);
    expect(shape(result.models).CodeGrant).toBe('client_secret, grant_type as grantType');
  });
});

describe('applyFieldHintsToCopies: a new domain name and the bases of a model', () => {
  // The copies of a variant with a base. `client_secret` is omitted.
  const base = (): Model => model('BaseGrantPublicClient', [field('grant_type')]);
  const code = (): Model =>
    model('CodeGrantPublicClient', [inherited('grant_type', 'BaseGrantPublicClient'), field('code')], {
      bases: [modelRef('BaseGrantPublicClient')],
    });
  const password = (): Model =>
    model('PasswordGrantPublicClient', [inherited('grant_type', 'BaseGrantPublicClient'), field('password')], {
      bases: [modelRef('BaseGrantPublicClient')],
    });
  const full = specOf([model('Token', [field('access_token')])]);
  const run = (models: Model[], hints: FieldHints): Record<string, string> =>
    shape(applyFieldHintsToCopies(full, specOf([...full.models, ...models]), hints).models);

  it('drops the base of a copy that gives a field of the base another domain name', () => {
    expect(run([base(), code(), password()], { CodeGrantPublicClient: { grant_type: 'kind' } })).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type',
      // The field is the field of the copy itself now.
      CodeGrantPublicClient: 'grant_type as kind, code',
      PasswordGrantPublicClient: 'extends BaseGrantPublicClient, grant_type <BaseGrantPublicClient>, password',
    });
  });

  it('removes the `bases` key of a model that keeps no base', () => {
    const result = applyFieldHintsToCopies(full, specOf([...full.models, base(), code()]), {
      CodeGrantPublicClient: { grant_type: 'kind' },
    });
    const copy = result.models.find((m) => m.name === 'CodeGrantPublicClient')!;
    expect('bases' in copy).toBe(false);
    expect(copy.fields.every((f) => !('inheritedFrom' in f))).toBe(true);
  });

  it('keeps the base of a copy that gives a field of its own another domain name', () => {
    expect(run([base(), code()], { CodeGrantPublicClient: { code: 'authCode' } })).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type',
      CodeGrantPublicClient: 'extends BaseGrantPublicClient, grant_type <BaseGrantPublicClient>, code as authCode',
    });
  });

  it('drops the base from each model that extends a copy with a new domain name', () => {
    expect(run([base(), code(), password()], { BaseGrantPublicClient: { grant_type: 'kind' } })).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type as kind',
      // The models keep the field with no domain name, as a model of the
      // document does when only its base gets a hint.
      CodeGrantPublicClient: 'grant_type, code',
      PasswordGrantPublicClient: 'grant_type, password',
    });
  });

  it('keeps the base when the model and its base get the same domain name', () => {
    const hints = { BaseGrantPublicClient: { grant_type: 'kind' }, CodeGrantPublicClient: { grant_type: 'kind' } };
    expect(run([base(), code(), password()], hints)).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type as kind',
      CodeGrantPublicClient: 'extends BaseGrantPublicClient, grant_type as kind <BaseGrantPublicClient>, code',
      PasswordGrantPublicClient: 'grant_type, password',
    });
    // Two different names end the relation.
    expect(
      run([base(), code()], {
        BaseGrantPublicClient: { grant_type: 'kind' },
        CodeGrantPublicClient: { grant_type: 'type' },
      }),
    ).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type as kind',
      CodeGrantPublicClient: 'grant_type as type, code',
    });
  });

  it('drops only the bases that declare the field, and keeps the fields of the base that stays', () => {
    const scoped = model('ScopedPublicClient', [field('scope')]);
    const two = model(
      'CodeGrantPublicClient',
      [inherited('grant_type', 'BaseGrantPublicClient'), inherited('scope', 'ScopedPublicClient'), field('code')],
      { bases: [modelRef('BaseGrantPublicClient'), modelRef('ScopedPublicClient')] },
    );
    expect(run([base(), scoped, two], { CodeGrantPublicClient: { scope: 'scopes' } })).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type',
      ScopedPublicClient: 'scope',
      CodeGrantPublicClient: 'extends BaseGrantPublicClient, grant_type <BaseGrantPublicClient>, scope as scopes, code',
    });
    // A field that two bases declare ends the two relations.
    const tagged = model('TaggedPublicClient', [field('grant_type')]);
    const both = model('CodeGrantPublicClient', [inherited('grant_type', 'BaseGrantPublicClient'), field('code')], {
      bases: [modelRef('BaseGrantPublicClient'), modelRef('TaggedPublicClient')],
    });
    expect(run([base(), tagged, both], { CodeGrantPublicClient: { grant_type: 'kind' } })).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type',
      TaggedPublicClient: 'grant_type',
      CodeGrantPublicClient: 'grant_type as kind, code',
    });
  });

  it('drops the base of a model that declares a field of the base again, when the two names differ', () => {
    // `grant_type` is a declaration of the copy itself that fits the field of the base.
    const again = model(
      'CodeGrantPublicClient',
      [field('grant_type', { type: { kind: 'literal', value: 'code' } }), field('code')],
      { bases: [modelRef('BaseGrantPublicClient')] },
    );
    expect(run([base(), again], { CodeGrantPublicClient: { grant_type: 'kind' } })).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type',
      CodeGrantPublicClient: 'grant_type as kind, code',
    });
  });

  it('reads a base of a base through the fields that the base ends with', () => {
    // `BaseGrantPublicClient` extends `SecretPublicClient` and has its field.
    const secret = model('SecretPublicClient', [field('realm')]);
    const middle = model('BaseGrantPublicClient', [inherited('realm', 'SecretPublicClient'), field('grant_type')], {
      bases: [modelRef('SecretPublicClient')],
    });
    const leaf = model(
      'CodeGrantPublicClient',
      [inherited('realm', 'BaseGrantPublicClient'), inherited('grant_type', 'BaseGrantPublicClient'), field('code')],
      { bases: [modelRef('BaseGrantPublicClient')] },
    );
    expect(run([secret, middle, leaf], { BaseGrantPublicClient: { realm: 'tenant' } })).toEqual({
      Token: 'access_token',
      SecretPublicClient: 'realm',
      BaseGrantPublicClient: 'realm as tenant, grant_type',
      CodeGrantPublicClient: 'realm, grant_type, code',
    });
    expect(run([secret, middle, leaf], { SecretPublicClient: { realm: 'tenant' } })).toEqual({
      Token: 'access_token',
      SecretPublicClient: 'realm as tenant',
      // The copy in the middle drops its base. The leaf agrees with the
      // middle on each field, so it keeps the middle.
      BaseGrantPublicClient: 'realm, grant_type',
      CodeGrantPublicClient:
        'extends BaseGrantPublicClient, realm <BaseGrantPublicClient>, grant_type <BaseGrantPublicClient>, code',
    });
  });

  it('drops the base of a model of the document that extends a copy', () => {
    // A model that only request bodies read changes in place, and its base can be a copy.
    const inPlace = model('CodeGrant', [inherited('grant_type', 'BaseGrantPublicClient'), field('code')], {
      bases: [modelRef('BaseGrantPublicClient')],
    });
    const fullWithModel = specOf([model('CodeGrant', [field('client_secret'), field('grant_type'), field('code')])]);
    const result = applyFieldHintsToCopies(fullWithModel, specOf([inPlace, base()]), {
      BaseGrantPublicClient: { grant_type: 'kind' },
      // The parser read this entry. The step does not apply it a second time.
      CodeGrant: { code: 'authCode' },
    });
    expect(shape(result.models)).toEqual({
      CodeGrant: 'grant_type, code',
      BaseGrantPublicClient: 'grant_type as kind',
    });
  });

  it('reads a base that is a union through the fields of its variants', () => {
    const device = model('DevicePublicClient', [field('kind'), field('serial')]);
    const browser = model('Browser', [field('kind'), field('agent')]);
    const origin = model('OriginPublicClient', [], {
      variants: [modelRef('DevicePublicClient'), modelRef('Browser')],
      compositionKind: 'oneOf',
    });
    const grant = (): Model =>
      model('CodeGrantPublicClient', [field('kind'), field('code')], { bases: [modelRef('OriginPublicClient')] });
    const fullWithBrowser = specOf([browser]);
    const runUnion = (hints: FieldHints): Record<string, string> =>
      shape(applyFieldHintsToCopies(fullWithBrowser, specOf([browser, device, origin, grant()]), hints).models);

    // A field that no variant declares: the base stays.
    expect(runUnion({ CodeGrantPublicClient: { code: 'authCode' } }).CodeGrantPublicClient).toBe(
      'extends OriginPublicClient, kind, code as authCode',
    );
    // A field that the variants declare with another name: the base goes.
    expect(runUnion({ CodeGrantPublicClient: { kind: 'origin' } }).CodeGrantPublicClient).toBe('kind as origin, code');
    // A variant that is a copy gets a name: the base goes from the model that keeps the old name.
    expect(runUnion({ DevicePublicClient: { kind: 'origin' } }).CodeGrantPublicClient).toBe('kind, code');
    // A field of a variant that the model does not have: the base stays.
    expect(runUnion({ DevicePublicClient: { serial: 'number' } }).CodeGrantPublicClient).toBe(
      'extends OriginPublicClient, kind, code',
    );
    // One variant agrees and one does not: the step drops the base. The
    // parser can keep such a base. A base that the step drops with no need
    // costs an emitter nothing.
    expect(
      runUnion({ CodeGrantPublicClient: { kind: 'origin' }, DevicePublicClient: { kind: 'origin' } })
        .CodeGrantPublicClient,
    ).toBe('kind as origin, code');
  });

  it('reads a variant under a nullable wrapper, an inline union and a union in a union, and a dispatcher', () => {
    const device = model('DevicePublicClient', [field('kind')]);
    const inner = model('InnerPublicClient', [], {
      variants: [{ kind: 'nullable', inner: modelRef('DevicePublicClient') }],
      compositionKind: 'anyOf',
    });
    const outer = model('OriginPublicClient', [], {
      variants: [{ kind: 'union', variants: [STRING, modelRef('InnerPublicClient')] }],
      compositionKind: 'oneOf',
    });
    const dispatcher = model('RoutePublicClient', [], {
      discriminator: { property: 'kind', mapping: { device: 'DevicePublicClient', none: 'Missing' } },
    });
    const full = specOf([]);
    for (const [name, baseModel] of [
      ['OriginPublicClient', outer],
      ['RoutePublicClient', dispatcher],
    ] as const) {
      const grant = model('CodeGrantPublicClient', [field('kind'), field('code')], { bases: [modelRef(name)] });
      const models = [device, inner, baseModel, grant];
      expect(
        shape(applyFieldHintsToCopies(full, specOf(models), { DevicePublicClient: { kind: 'origin' } }).models)
          .CodeGrantPublicClient,
      ).toBe('kind, code');
      expect(
        shape(applyFieldHintsToCopies(full, specOf(models), { CodeGrantPublicClient: { code: 'authCode' } }).models)
          .CodeGrantPublicClient,
      ).toBe(`extends ${name}, kind, code as authCode`);
    }
  });

  it('stops at a union that names itself, and leaves a base that no model has', () => {
    const loop = model('LoopPublicClient', [field('kind')], {
      variants: [modelRef('LoopPublicClient'), modelRef('OtherPublicClient')],
      compositionKind: 'oneOf',
    });
    const other = model('OtherPublicClient', [field('kind')], {
      variants: [modelRef('LoopPublicClient')],
      compositionKind: 'oneOf',
    });
    const grant = model('CodeGrantPublicClient', [field('kind'), field('code')], {
      bases: [modelRef('LoopPublicClient'), modelRef('Missing'), STRING],
    });
    const full = specOf([]);
    const result = applyFieldHintsToCopies(full, specOf([loop, other, grant]), {
      CodeGrantPublicClient: { kind: 'origin' },
    });
    const copy = result.models.find((m) => m.name === 'CodeGrantPublicClient')!;
    expect(copy.bases).toEqual([modelRef('Missing'), STRING]);
    expect(shape([copy]).CodeGrantPublicClient).toBe('extends Missing & primitive, kind as origin, code');
  });

  it('decides each base on the models as they are before a base is dropped: the order has no effect', () => {
    const hints = { BaseGrantPublicClient: { grant_type: 'kind' }, CodeGrantPublicClient: { code: 'authCode' } };
    const forward = run([base(), code(), password()], hints);
    const backward = run([password(), code(), base()], hints);
    expect(backward).toEqual(forward);
    expect(forward).toEqual({
      Token: 'access_token',
      BaseGrantPublicClient: 'grant_type as kind',
      CodeGrantPublicClient: 'grant_type, code as authCode',
      PasswordGrantPublicClient: 'grant_type, password',
    });
  });

  it('gives the same spec when it runs on its own result', () => {
    const hints = { BaseGrantPublicClient: { grant_type: 'kind' }, CodeGrantPublicClient: { code: 'authCode' } };
    const emitted = specOf([...full.models, base(), code(), password()]);
    const once = applyFieldHintsToCopies(full, emitted, hints);
    expect(applyFieldHintsToCopies(full, once, hints)).toBe(once);
  });
});

describe('applyFieldHintsToCopies: a new domain name in a model below a field', () => {
  // The parser gives an inline object below a field a model for each model
  // that has the field: `BaseGrantMeta` and `CodeGrantMeta`. A run can copy
  // the two, so the copy and its base name two models for one field.
  const BASE_META = 'BaseGrantMetaPublicClient';
  const CODE_META = 'CodeGrantMetaPublicClient';
  const base = (type: TypeRef = modelRef(BASE_META)): Model =>
    model('BaseGrantPublicClient', [field('grant_type'), field('meta', { type })]);
  const code = (type: TypeRef = modelRef(CODE_META), declaredAgain = false): Model =>
    model(
      'CodeGrantPublicClient',
      [
        inherited('grant_type', 'BaseGrantPublicClient'),
        declaredAgain ? field('meta', { type }) : inherited('meta', 'BaseGrantPublicClient', { type }),
        field('code'),
      ],
      { bases: [modelRef('BaseGrantPublicClient')] },
    );
  const metas = (fields: () => Field[] = () => [field('tag')]): Model[] => [
    model(BASE_META, fields()),
    model(CODE_META, fields()),
  ];
  const full = specOf([]);
  /** What the copy `CodeGrantPublicClient` holds after the step. */
  const run = (models: Model[], hints: FieldHints): string =>
    shape(applyFieldHintsToCopies(full, specOf(models), hints).models).CodeGrantPublicClient;
  const KEPT = 'extends BaseGrantPublicClient, grant_type <BaseGrantPublicClient>, meta <BaseGrantPublicClient>, code';
  const DROPPED = 'grant_type, meta, code';

  it('drops the base when the model below the field gets a name on one side only', () => {
    const models = (): Model[] => [base(), code(), ...metas()];
    // The copy takes `meta` from its base. With a name on `CodeGrantMetaPublicClient`
    // only, an emitter that takes the field from the base loses that name.
    expect(run(models(), { [CODE_META]: { tag: 'label' } })).toBe(DROPPED);
    expect(run(models(), { [BASE_META]: { tag: 'label' } })).toBe(DROPPED);
    expect(run(models(), { [BASE_META]: { tag: 'label' }, [CODE_META]: { tag: 'other' } })).toBe(DROPPED);
    // One name on the two sides: the two models are equal again.
    expect(run(models(), { [BASE_META]: { tag: 'label' }, [CODE_META]: { tag: 'label' } })).toBe(KEPT);
    // A name that the model had before is no new name.
    const named = (): Model[] => [base(), code(), ...metas(() => [field('tag', { domainName: 'label' })])];
    expect(run(named(), { [CODE_META]: { tag: 'label' } })).toBe(KEPT);
  });

  it('keeps the base when the two fields name one model: a new name there is on the two sides', () => {
    const shared = model('MetaPublicClient', [field('tag')]);
    const models = [base(modelRef('MetaPublicClient')), code(modelRef('MetaPublicClient')), shared];
    const result = applyFieldHintsToCopies(full, specOf(models), { MetaPublicClient: { tag: 'label' } });
    expect(shape(result.models)).toEqual({
      BaseGrantPublicClient: 'grant_type, meta',
      CodeGrantPublicClient: KEPT,
      MetaPublicClient: 'tag as label',
    });
  });

  it.each<[string, (name: string) => TypeRef]>([
    ['a list', (name) => ({ kind: 'array', items: modelRef(name) })],
    ['a nullable type', (name) => ({ kind: 'nullable', inner: modelRef(name) })],
    ['the values of a map', (name) => ({ kind: 'map', valueType: modelRef(name) })],
    ['the keys of a map', (name) => ({ kind: 'map', valueType: STRING, keyType: modelRef(name) })],
    ['a union', (name) => ({ kind: 'union', variants: [STRING, modelRef(name)] })],
    ['a list of nullable types', (name) => ({ kind: 'array', items: { kind: 'nullable', inner: modelRef(name) } })],
  ])('reads the two models through %s', (_name, wrap) => {
    const models = (): Model[] => [base(wrap(BASE_META)), code(wrap(CODE_META)), ...metas()];
    expect(run(models(), { [CODE_META]: { tag: 'label' } })).toBe(DROPPED);
    expect(run(models(), { [BASE_META]: { tag: 'label' }, [CODE_META]: { tag: 'label' } })).toBe(KEPT);
    // A name for a field of the copy itself parts no pair.
    expect(run(models(), { CodeGrantPublicClient: { code: 'authCode' } })).toBe(
      'extends BaseGrantPublicClient, grant_type <BaseGrantPublicClient>, meta <BaseGrantPublicClient>, code as authCode',
    );
  });

  it('reads a model two levels below the field, and the variants of a model', () => {
    const deep = (): Model[] => [
      base(),
      code(),
      model(BASE_META, [field('limit', { type: modelRef('BaseLimitPublicClient') })]),
      model(CODE_META, [field('limit', { type: modelRef('CodeLimitPublicClient') })]),
      model('BaseLimitPublicClient', [field('unit')]),
      model('CodeLimitPublicClient', [field('unit')]),
    ];
    expect(run(deep(), { CodeLimitPublicClient: { unit: 'per' } })).toBe(DROPPED);
    expect(run(deep(), { CodeLimitPublicClient: { unit: 'per' }, BaseLimitPublicClient: { unit: 'per' } })).toBe(KEPT);

    // The two models below the field are unions, and each names its own variant.
    const unions = (): Model[] => [
      base(),
      code(),
      model(BASE_META, [], { variants: [modelRef('BaseLimitPublicClient')], compositionKind: 'oneOf' }),
      model(CODE_META, [], { variants: [modelRef('CodeLimitPublicClient')], compositionKind: 'oneOf' }),
      model('BaseLimitPublicClient', [field('unit')]),
      model('CodeLimitPublicClient', [field('unit')]),
    ];
    expect(run(unions(), { CodeLimitPublicClient: { unit: 'per' } })).toBe(DROPPED);
    expect(run(unions(), { BaseLimitPublicClient: { unit: 'per' } })).toBe(DROPPED);
    expect(run(unions(), {})).toBe(KEPT);
  });

  it('drops the base for a new name below a field that has two forms on the two sides', () => {
    // The copy declares `meta` again, with one model where the base has a
    // nullable type or a union. The step cannot pair the two types, so a new
    // name in a model that one of them reaches parts them.
    const again = 'extends BaseGrantPublicClient, grant_type <BaseGrantPublicClient>, meta, code';
    for (const baseType of [
      { kind: 'nullable', inner: modelRef(BASE_META) },
      { kind: 'union', variants: [modelRef(BASE_META), STRING] },
    ] as TypeRef[]) {
      const models = (): Model[] => [base(baseType), code(modelRef(CODE_META), true), ...metas()];
      expect(run(models(), {})).toBe(again);
      expect(run(models(), { [CODE_META]: { tag: 'label' } })).toBe(DROPPED);
      expect(run(models(), { [BASE_META]: { tag: 'label' } })).toBe(DROPPED);
      // A name in a model that the two types do not reach parts nothing.
      const other = model('OtherPublicClient', [field('tag')]);
      expect(run([...models(), other], { OtherPublicClient: { tag: 'label' } })).toBe(again);
    }
    // Two unions with two numbers of variants are two forms too.
    const wide: TypeRef = { kind: 'union', variants: [modelRef(BASE_META), STRING] };
    const narrow: TypeRef = { kind: 'union', variants: [modelRef(CODE_META)] };
    const models = (): Model[] => [base(wide), code(narrow, true), ...metas()];
    expect(run(models(), { [BASE_META]: { tag: 'label' } })).toBe(DROPPED);
    expect(run(models(), {})).toBe(again);
  });

  it('stops at a model that reaches itself, and reads a field that only one of the two models has as no pair', () => {
    const loop = (name: string, more: Field[] = []): Model =>
      model(name, [field('tag'), field('next', { type: modelRef(name) }), ...more]);
    const models = (): Model[] => [base(), code(), loop(BASE_META), loop(CODE_META, [field('extra')])];
    expect(run(models(), {})).toBe(KEPT);
    expect(run(models(), { [CODE_META]: { extra: 'more' } })).toBe(KEPT);
    expect(run(models(), { [CODE_META]: { tag: 'label' } })).toBe(DROPPED);
    // The two models name each other: the walk ends.
    const cross = (): Model[] => [
      base(),
      code(),
      model(BASE_META, [field('tag'), field('next', { type: modelRef(CODE_META) })]),
      model(CODE_META, [field('tag'), field('next', { type: modelRef(BASE_META) })]),
    ];
    expect(run(cross(), {})).toBe(KEPT);
    expect(run(cross(), { [CODE_META]: { tag: 'label' } })).toBe(DROPPED);
    // A type that names a model that the spec does not hold parts nothing.
    expect(run([base(modelRef('Missing')), code(), ...metas()], { [CODE_META]: { tag: 'label' } })).toBe(KEPT);
  });

  it('reads the field of a variant of a base that is a union in the same way', () => {
    const variant = model('DevicePublicClient', [field('meta', { type: modelRef(BASE_META) })]);
    const origin = model('OriginPublicClient', [], {
      variants: [modelRef('DevicePublicClient')],
      compositionKind: 'oneOf',
    });
    const grant = (): Model =>
      model('CodeGrantPublicClient', [field('meta', { type: modelRef(CODE_META) }), field('code')], {
        bases: [modelRef('OriginPublicClient')],
      });
    const models = (): Model[] => [variant, origin, grant(), ...metas()];
    expect(run(models(), {})).toBe('extends OriginPublicClient, meta, code');
    expect(run(models(), { [CODE_META]: { tag: 'label' } })).toBe('meta, code');
    expect(run(models(), { [BASE_META]: { tag: 'label' }, [CODE_META]: { tag: 'label' } })).toBe(
      'extends OriginPublicClient, meta, code',
    );
  });
});
