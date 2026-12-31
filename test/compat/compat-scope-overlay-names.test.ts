import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import {
  specDerivedNames,
  specDerivedFieldPaths,
  specDerivedMethodPaths,
  specDerivedEnumValues,
  filterSurface,
} from '../../src/compat/spec-filter.js';
import type { ModelNameOverlay, ScopeOverlay } from '../../src/compat/spec-filter.js';
import { detectStaleSymbols } from '../../src/compat/staleness.js';
import type { StalenessDocument } from '../../src/compat/staleness.js';
import { buildOverlayLookup } from '../../src/compat/overlay.js';
import { nodeHints } from '../../src/compat/language-hints.js';
import type { ApiInterface, ApiSurface, LanguageHints } from '../../src/compat/types.js';
import type { ApiSpec, Model, TypeRef } from '../../src/ir/types.js';

// Follow-up of #825. The compat overlay gives a model the name of its type in
// the existing SDK (`OverlayLookup.modelNameByIR`), and `generate
// --api-surface` writes the model below that name. The compat scope held a
// model below its IR name only: `specDerivedNames` and
// `specDerivedFieldPaths` did not read the overlay. A baseline type with a
// name of its own (`UserOptions` for the model `CreateUser`) was thus out of
// scope, and `verify` did not compare it. Now the two functions and the
// staleness check read the names of the overlay.

describe('the compat scope holds the baseline name that the overlay gives a model (follow-up of #825)', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'oagen-scope-names-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
  const ok = (schema: unknown) => ({ '200': { description: 'ok', ...json(schema) } });
  const str = { type: 'string' };
  const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });

  /**
   * `POST /users` sends `CreateUser` and returns `User`. `User` reads
   * `Profile` through a field, and `GET /sessions` returns a list of
   * `Session`, which reads the enum `SessionStatus`.
   */
  const doc = (
    openapi: string,
    options: { body?: string[]; bodyName?: string; sessions?: boolean; more?: Record<string, unknown> } = {},
  ) => {
    const bodyName = options.bodyName ?? 'CreateUser';
    return {
      openapi,
      info: { title: 'Repro', version: '1.0.0' },
      paths: {
        '/users': {
          post: {
            operationId: 'createUser',
            tags: ['Users'],
            requestBody: json(ref(bodyName)),
            responses: ok(ref('User')),
          },
        },
        ...(options.sessions === false
          ? {}
          : {
              '/sessions': {
                get: {
                  operationId: 'listSessions',
                  tags: ['Sessions'],
                  responses: ok({ type: 'array', items: ref('Session') }),
                },
              },
            }),
      },
      components: {
        schemas: {
          User: object({ id: str, email: str, profile: ref('Profile') }),
          Profile: object({ bio: str, url: str }),
          [bodyName]: object(
            Object.fromEntries((options.body ?? ['email', 'name', 'password', 'locale']).map((f) => [f, str])),
          ),
          ...(options.sessions === false
            ? {}
            : {
                Session: object({ id: str, user_id: str, status: ref('SessionStatus') }),
                SessionStatus: { type: 'string', enum: ['active', 'expired'] },
              }),
          ...options.more,
        },
      },
    };
  };
  let count = 0;
  const parse = async (document: unknown): Promise<ApiSpec> => {
    const file = join(dir, `spec-${count++}.json`);
    writeFileSync(file, JSON.stringify(document));
    return parseSpec(file);
  };
  const sorted = (set: Iterable<string>) => [...set].sort();
  /** No derived name: each name below is a name of the document or of the overlay. */
  const plainHints: LanguageHints = { ...nodeHints, derivedModelNames: () => [] };
  const namesOf = (entries: Record<string, string>): ModelNameOverlay => ({
    modelNameByIR: new Map(Object.entries(entries)),
  });
  /** The names that the existing SDK has for three models. `User` has its own name. */
  const sdkNames = { CreateUser: 'UserOptions', User: 'User', Profile: 'UserProfile', Session: 'UserSession' };
  const overlay = namesOf(sdkNames);

  const iface = (name: string, fields: string[]): ApiInterface => ({
    name,
    fields: Object.fromEntries(fields.map((f) => [f, { name: f, type: 'string', optional: false }])),
    extends: [],
  });
  const surface = (interfaces: ApiInterface[]): ApiSurface => ({
    language: 'node',
    extractedFrom: '/sdk',
    extractedAt: '2026-01-01T00:00:00.000Z',
    classes: {},
    interfaces: Object.fromEntries(interfaces.map((i) => [i.name, i])),
    typeAliases: {},
    enums: {},
    exports: {},
  });
  /** The baseline as `runCompatCheck` scopes it. */
  const scoped = (baseline: ApiSurface, spec: ApiSpec, hints: LanguageHints, names?: ModelNameOverlay): ApiSurface =>
    filterSurface(baseline, specDerivedNames(spec, hints, undefined, names), {
      fieldPaths: specDerivedFieldPaths(spec, hints, names),
      methodPaths: specDerivedMethodPaths(spec),
      enumValues: specDerivedEnumValues(spec),
    });
  const fieldsOf = (scopedSurface: ApiSurface) =>
    Object.fromEntries(Object.entries(scopedSurface.interfaces).map(([name, i]) => [name, Object.keys(i.fields)]));

  // The OpenAPI version changes no result of these tests. They run for one version.
  describe.each(['3.1.0'])('OpenAPI %s', (openapi) => {
    describe('specDerivedNames', () => {
      it('holds the name of the overlay for each model, and the IR name too', async () => {
        const spec = await parse(doc(openapi));
        const before = sorted(specDerivedNames(spec, plainHints));
        expect(before).toEqual(['CreateUser', 'Profile', 'Session', 'SessionStatus', 'Sessions', 'User', 'Users']);
        // Before, the overlay did not change the names.
        expect(sorted(specDerivedNames(spec, plainHints, undefined, overlay))).toEqual([
          'CreateUser',
          'Profile',
          'Session',
          'SessionStatus',
          'Sessions',
          'User',
          'UserOptions',
          'UserProfile',
          'UserSession',
          'Users',
        ]);
      });

      it('holds the names that the language derives from the name of the overlay', async () => {
        const spec = await parse(doc(openapi));
        const names = specDerivedNames(spec, nodeHints, undefined, namesOf({ CreateUser: 'UserOptions' }));
        // The names of before: the IR name, and the names derived from it.
        expect([...names]).toEqual(
          expect.arrayContaining(['CreateUser', 'CreateUserResponse', 'SerializedCreateUser']),
        );
        expect(sorted([...names].filter((name) => name.includes('UserOptions')))).toEqual([
          'SerializedUserOptions',
          'UserOptions',
          'UserOptionsResponse',
        ]);
        // No other name is new.
        const before = specDerivedNames(spec, nodeHints);
        expect(sorted([...names].filter((name) => !before.has(name)))).toEqual([
          'SerializedUserOptions',
          'UserOptions',
          'UserOptionsResponse',
        ]);
      });

      const methodsOnly: ScopeOverlay = { methodByOperation: new Map() };
      it.each<{ name: string; given: ModelNameOverlay | undefined }>([
        { name: 'no overlay', given: undefined },
        { name: 'an overlay with no name map', given: {} },
        { name: 'an overlay with the methods only', given: methodsOnly },
        { name: 'an empty name map', given: namesOf({}) },
        { name: 'each model with its own name', given: namesOf({ CreateUser: 'CreateUser', User: 'User' }) },
        { name: 'an entry for a model that the spec does not hold', given: namesOf({ Ghost: 'GhostOptions' }) },
        { name: 'an entry with the name of an enum', given: namesOf({ SessionStatus: 'UserSessionStatus' }) },
        { name: 'an entry with the name of a service', given: namesOf({ Users: 'UsersApi' }) },
      ])('adds no name with $name', async ({ given }) => {
        const spec = await parse(doc(openapi));
        for (const hints of [plainHints, nodeHints]) {
          expect(sorted(specDerivedNames(spec, hints, undefined, given))).toEqual(
            sorted(specDerivedNames(spec, hints)),
          );
          expect(sorted(specDerivedFieldPaths(spec, hints, given))).toEqual(sorted(specDerivedFieldPaths(spec, hints)));
        }
      });

      it('reads the overlay for a model that only a type reference names', async () => {
        // A spec whose list of models does not hold the model of a response.
        const spec = await parse(doc(openapi));
        const pruned: ApiSpec = { ...spec, models: spec.models.filter((m) => m.name !== 'Session') };
        expect(sorted(specDerivedNames(pruned, plainHints))).toContain('Session');
        expect(sorted(specDerivedNames(pruned, plainHints, undefined, overlay))).toContain('UserSession');
      });

      it('reads the resolution and the overlay together', async () => {
        const spec = await parse(doc(openapi));
        const resolution = { mountRules: { Users: 'Accounts' } };
        const names = specDerivedNames(spec, plainHints, resolution, overlay);
        expect(names.has('Accounts')).toBe(true);
        expect(names.has('Users')).toBe(false);
        expect(names.has('UserOptions')).toBe(true);
      });
    });

    describe('specDerivedFieldPaths', () => {
      it('holds each field of a model below the name of the overlay', async () => {
        const spec = await parse(doc(openapi));
        const before = specDerivedFieldPaths(spec, plainHints);
        const paths = specDerivedFieldPaths(spec, plainHints, overlay);
        expect(sorted([...paths].filter((path) => !before.has(path)))).toEqual([
          'UserOptions.email',
          'UserOptions.locale',
          'UserOptions.name',
          'UserOptions.password',
          'UserProfile.bio',
          'UserProfile.url',
          'UserSession.id',
          'UserSession.status',
          'UserSession.user_id',
        ]);
        // Each path of before is there.
        for (const path of before) expect(paths.has(path)).toBe(true);
      });

      it('holds each field below the names that the language derives from the name of the overlay', async () => {
        const spec = await parse(doc(openapi));
        const before = specDerivedFieldPaths(spec, nodeHints);
        const paths = specDerivedFieldPaths(spec, nodeHints, namesOf({ Profile: 'UserProfile' }));
        expect(sorted([...paths].filter((path) => !before.has(path)))).toEqual([
          'SerializedUserProfile.bio',
          'SerializedUserProfile.url',
          'UserProfile.bio',
          'UserProfile.url',
          'UserProfileResponse.bio',
          'UserProfileResponse.url',
        ]);
      });
    });

    describe('the scoped baseline', () => {
      /** The existing SDK: a type with a name of its own for three models, and a type that no model has. */
      const baseline = surface([
        iface('User', ['id', 'email', 'profile']),
        iface('UserOptions', ['email', 'name', 'password', 'locale', 'nickname']),
        iface('UserProfile', ['bio', 'url']),
        iface('UserSession', ['id', 'user_id', 'status']),
        iface('RequestOptions', ['timeout']),
      ]);

      it('holds the type of each model that the overlay names, with the fields of the model', async () => {
        const spec = await parse(doc(openapi));
        // Before: the scope held `User` only.
        expect(fieldsOf(scoped(baseline, spec, plainHints))).toEqual({ User: ['id', 'email', 'profile'] });
        expect(fieldsOf(scoped(baseline, spec, plainHints, overlay))).toEqual({
          User: ['id', 'email', 'profile'],
          // `nickname` is no field of `CreateUser`: the SDK added it by hand.
          UserOptions: ['email', 'name', 'password', 'locale'],
          UserProfile: ['bio', 'url'],
          UserSession: ['id', 'user_id', 'status'],
        });
      });

      it('is the scoped baseline of a document that gives each component the name of the SDK', async () => {
        // The oracle: with the names of the SDK in the document itself, the
        // scope needs no overlay.
        const spec = await parse(doc(openapi));
        const renamed = JSON.parse(
          Object.entries(sdkNames).reduce(
            (text, [from, to]) => text.split(`"${from}"`).join(`"${to}"`).split(`/${from}"`).join(`/${to}"`),
            JSON.stringify(doc(openapi)),
          ),
        );
        const oracle = await parse(renamed);
        expect(oracle.models.map((m) => m.name).sort()).toEqual(['User', 'UserOptions', 'UserProfile', 'UserSession']);
        expect(scoped(baseline, spec, plainHints, overlay)).toEqual(scoped(baseline, oracle, plainHints));
      });

      it('holds the names that buildOverlayLookup gives', async () => {
        // The overlay of the baseline itself: the match on the fields finds
        // the three types.
        const spec = await parse(doc(openapi));
        const built = buildOverlayLookup(baseline, undefined, spec, plainHints);
        expect(Object.fromEntries(built.modelNameByIR)).toEqual({
          CreateUser: 'UserOptions',
          Session: 'UserSession',
          User: 'User',
        });
        expect(Object.keys(scoped(baseline, spec, plainHints, built).interfaces)).toEqual([
          'User',
          'UserOptions',
          'UserSession',
        ]);
      });

      it('keeps a type alias and a class of the name of the overlay, with the members of the model', async () => {
        const spec = await parse(doc(openapi));
        const mixed: ApiSurface = {
          ...surface([]),
          typeAliases: {
            UserOptions: {
              name: 'UserOptions',
              value: '{ email: string; nickname: string }',
              fields: {
                email: { name: 'email', type: 'string', optional: false },
                nickname: { name: 'nickname', type: 'string', optional: false },
              },
            },
          },
          classes: {
            UserProfile: {
              name: 'UserProfile',
              methods: {},
              properties: {
                bio: { name: 'bio', type: 'string', readonly: false },
                handle: { name: 'handle', type: 'string', readonly: false },
              },
              constructorParams: [],
            },
          },
        };
        expect(scoped(mixed, spec, plainHints).typeAliases).toEqual({});
        expect(scoped(mixed, spec, plainHints).classes).toEqual({});
        const result = scoped(mixed, spec, plainHints, overlay);
        expect(Object.keys(result.typeAliases.UserOptions.fields ?? {})).toEqual(['email']);
        expect(Object.keys(result.classes.UserProfile.properties)).toEqual(['bio']);
      });
    });

    describe('detectStaleSymbols', () => {
      const live = surface([
        iface('User', ['id', 'email', 'profile']),
        iface('UserOptions', ['email', 'name', 'password', 'locale']),
        iface('UserProfile', ['bio', 'url']),
        iface('UserSession', ['id', 'user_id', 'status']),
      ]);
      const methods = { methodByOperation: new Map() };
      const withNames = (entries: Record<string, string>): ScopeOverlay => ({ ...methods, ...namesOf(entries) });
      const stale = (oldSpec: ApiSpec, newSpec: ApiSpec, overlayNew?: ScopeOverlay, overlayOld?: ScopeOverlay) =>
        detectStaleSymbols(live, oldSpec, newSpec, plainHints, undefined, overlayNew, undefined, overlayOld).map(
          (v) => v.message,
        );

      it('finds a field of the type stale when the model lost the field', async () => {
        const oldSpec = await parse(doc(openapi));
        const newSpec = await parse(doc(openapi, { body: ['email', 'name', 'password'] }));
        // Before: no stale symbol, with and without the overlay.
        expect(stale(oldSpec, newSpec)).toEqual([]);
        expect(stale(oldSpec, newSpec, methods)).toEqual([]);
        const expected = ['Field `UserOptions.locale` is no longer defined in the OpenAPI spec'];
        expect(stale(oldSpec, newSpec, withNames(sdkNames))).toEqual(expected);
        expect(stale(oldSpec, newSpec, withNames(sdkNames), withNames(sdkNames))).toEqual(expected);
      });

      it('finds the type stale when the new spec has no model for it, with the overlay of the old spec', async () => {
        const oldSpec = await parse(doc(openapi));
        const newSpec = await parse(doc(openapi, { sessions: false }));
        // The overlay of the new spec has no entry for `Session`: the new
        // spec does not hold the model.
        const { Session: _gone, ...newNames } = sdkNames;
        expect(stale(oldSpec, newSpec, withNames(newNames), withNames(sdkNames))).toEqual([
          'Interface `UserSession` is no longer defined in the OpenAPI spec',
        ]);
        // The class `Sessions` is no symbol of this live surface.
        expect(stale(oldSpec, newSpec)).toEqual([]);
      });

      it('does not find that type stale without the overlay of the old spec', async () => {
        // The two specs then read the overlay of the new spec, which has no
        // entry for a model that only the old spec holds.
        const oldSpec = await parse(doc(openapi));
        const newSpec = await parse(doc(openapi, { sessions: false }));
        const { Session: _gone, ...newNames } = sdkNames;
        expect(stale(oldSpec, newSpec, withNames(newNames))).toEqual([]);
      });

      it('reports the type one time, and not each field of it', async () => {
        const oldSpec = await parse(doc(openapi));
        const newSpec = await parse(doc(openapi, { sessions: false }));
        const found = detectStaleSymbols(
          live,
          oldSpec,
          newSpec,
          plainHints,
          undefined,
          withNames({ User: 'User' }),
          undefined,
          withNames(sdkNames),
        );
        expect(found.map((v) => v.symbolPath).sort()).toEqual(['UserOptions', 'UserProfile', 'UserSession']);
      });

      it('does not find the type stale when a model of the new spec takes it', async () => {
        const oldSpec = await parse(doc(openapi));
        const newSpec = await parse(doc(openapi, { bodyName: 'RegisterUser' }));
        const newNames = { ...sdkNames, RegisterUser: 'UserOptions' };
        expect(stale(oldSpec, newSpec, withNames(newNames), withNames(sdkNames))).toEqual([]);
        // The fields of the two models are compared below the name of the SDK.
        const fewer = await parse(doc(openapi, { bodyName: 'RegisterUser', body: ['email', 'name'] }));
        expect(stale(oldSpec, fewer, withNames(newNames), withNames(sdkNames))).toEqual([
          'Field `UserOptions.password` is no longer defined in the OpenAPI spec',
          'Field `UserOptions.locale` is no longer defined in the OpenAPI spec',
        ]);
      });

      it('finds no symbol stale when the two specs and the two overlays are the same', async () => {
        const spec = await parse(doc(openapi));
        expect(stale(spec, spec, withNames(sdkNames), withNames(sdkNames))).toEqual([]);
        expect(stale(spec, spec, withNames(sdkNames))).toEqual([]);
      });

      describe('with the new document (#855)', () => {
        const leftTheSpec = 'is no longer defined in the OpenAPI spec';
        const noReader = 'is in the OpenAPI spec, but no operation reads it';
        const notPublic = 'is in the OpenAPI spec, but it is not on the public-client surface';
        /** The spec of the scope: `spec` without one model and without the service that reads it. */
        const without = (spec: ApiSpec, model: string, service: string): ApiSpec => ({
          ...spec,
          services: spec.services.filter((s) => s.name !== service),
          models: spec.models.filter((m) => m.name !== model),
        });

        it('says why a type with a name of the SDK is stale', async () => {
          // The new document keeps the component `Session`, and no operation
          // reads it. The spec of the scope thus does not hold the model,
          // and the overlay of the new spec has no entry for it.
          const oldSpec = await parse(doc(openapi));
          const document = await parse(doc(openapi));
          const newSpec = without(document, 'Session', 'Sessions');
          const { Session: _gone, ...newNames } = sdkNames;
          const messages = (given?: StalenessDocument) =>
            detectStaleSymbols(
              live,
              oldSpec,
              newSpec,
              plainHints,
              undefined,
              withNames(newNames),
              given,
              withNames(sdkNames),
            ).map((v) => v.message);

          // Without the document, as before.
          expect(messages()).toEqual([`Interface \`UserSession\` ${leftTheSpec}`]);
          // The document holds `Session`: the type left the SDK, and not the spec.
          expect(messages({ spec: document })).toEqual([`Interface \`UserSession\` ${noReader}`]);
          expect(messages({ spec: document, publicClient: true })).toEqual([`Interface \`UserSession\` ${notPublic}`]);
          // The document does not hold `Session`: the type left the spec.
          expect(messages({ spec: newSpec })).toEqual([`Interface \`UserSession\` ${leftTheSpec}`]);
          expect(messages({ spec: newSpec, publicClient: true })).toEqual([`Interface \`UserSession\` ${leftTheSpec}`]);
        });

        it('says that the type left the spec when the new spec holds its model below a different name', async () => {
          // `CreateUser` is a model of the old spec and of the new spec. The
          // overlay of the old spec gives it `UserOptions`, and the overlay
          // of the new spec gives it a different type. The model has a
          // reader, so the cause is not "no operation reads it".
          const spec = await parse(doc(openapi));
          const newNames = { ...sdkNames, CreateUser: 'CreateUserBody' };
          for (const publicClient of [false, true]) {
            const found = detectStaleSymbols(
              live,
              spec,
              spec,
              plainHints,
              undefined,
              withNames(newNames),
              { spec, publicClient },
              withNames(sdkNames),
            );
            expect(found.map((v) => v.message)).toEqual([`Interface \`UserOptions\` ${leftTheSpec}`]);
          }
        });

        it('says why a field of a type with a name of the SDK is stale', async () => {
          // The surface of a public-client run removed `locale` from
          // `CreateUser`, and the document still has the field.
          const document = await parse(doc(openapi));
          const newSpec: ApiSpec = {
            ...document,
            models: document.models.map((m) =>
              m.name === 'CreateUser' ? { ...m, fields: m.fields.filter((f) => f.name !== 'locale') } : m,
            ),
          };
          const messages = (given?: StalenessDocument) =>
            detectStaleSymbols(
              live,
              document,
              newSpec,
              plainHints,
              undefined,
              withNames(sdkNames),
              given,
              withNames(sdkNames),
            ).map((v) => v.message);
          expect(messages()).toEqual([`Field \`UserOptions.locale\` ${leftTheSpec}`]);
          expect(messages({ spec: document, publicClient: true })).toEqual([
            `Field \`UserOptions.locale\` ${notPublic}`,
          ]);
          expect(messages({ spec: newSpec, publicClient: true })).toEqual([
            `Field \`UserOptions.locale\` ${leftTheSpec}`,
          ]);
        });

        it('gives the same stale symbols with and without the document', async () => {
          const oldSpec = await parse(doc(openapi));
          const document = await parse(doc(openapi, { body: ['email', 'name'] }));
          const newSpec = without(document, 'Session', 'Sessions');
          const { Session: _gone, ...newNames } = sdkNames;
          const paths = (given?: StalenessDocument) =>
            detectStaleSymbols(
              live,
              oldSpec,
              newSpec,
              plainHints,
              undefined,
              withNames(newNames),
              given,
              withNames(sdkNames),
            ).map((v) => v.symbolPath);
          expect(paths()).toEqual(['UserSession', 'UserOptions.password', 'UserOptions.locale']);
          expect(paths({ spec: document })).toEqual(paths());
          expect(paths({ spec: document, publicClient: true })).toEqual(paths());
        });
      });
    });
  });

  describe('each spec of a family of generated specs', () => {
    // Specs made by hand, with a seed: models with fields, references
    // between them, enums, and an overlay that gives some models a name.
    const random = (seed: number) => () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const model = (name: string): TypeRef => ({ kind: 'model', name });
    const primitive: TypeRef = { kind: 'primitive', type: 'string' };
    const build = (seed: number) => {
      const next = random(seed + 1);
      const pick = (n: number) => Math.floor(next() * n);
      const modelCount = 2 + pick(5);
      const names = Array.from({ length: modelCount }, (_, i) => `Model${i}`);
      const models: Model[] = names.map((name, i) => ({
        name,
        fields: Array.from({ length: pick(5) }, (_, f) => ({
          name: `field_${(i + f) % 6}`,
          type: next() < 0.3 ? model(names[pick(modelCount)]) : primitive,
          required: true,
        })),
      }));
      const spec: ApiSpec = {
        name: 'Generated',
        version: '1.0.0',
        baseUrl: '',
        services: [
          {
            name: 'Things',
            operations: [
              {
                name: 'list',
                httpMethod: 'get',
                path: '/things',
                pathParams: [],
                queryParams: [],
                headerParams: [],
                response: { kind: 'array', items: model(names[pick(modelCount)]) },
                errors: [],
                injectIdempotencyKey: false,
              },
            ],
          },
        ],
        models,
        enums: [{ name: 'Kind', values: [{ name: 'a', value: 'a' }] }],
        sdk: {} as ApiSpec['sdk'],
      };
      // Some models get a name of the SDK. Some entries name no model of the spec.
      const entries: Record<string, string> = {};
      for (const name of names) if (next() < 0.5) entries[name] = next() < 0.2 ? name : `${name}Dto`;
      if (next() < 0.5) entries.Ghost = 'GhostDto';
      const baseline = surface([
        ...names.map((name) => iface(name, ['field_0', 'field_1', 'extra'])),
        ...names.map((name) => iface(`${name}Dto`, ['field_0', 'field_1', 'field_2', 'extra'])),
        iface('GhostDto', ['field_0']),
        iface('Handwritten', ['field_0']),
      ]);
      return { spec, names, entries, baseline };
    };

    it('adds the names of the overlay for the models of the spec, and no other name', () => {
      for (let seed = 0; seed < 300; seed++) {
        const { spec, entries } = build(seed);
        for (const hints of [plainHints, nodeHints]) {
          const before = specDerivedNames(spec, hints);
          const names = specDerivedNames(spec, hints, undefined, namesOf(entries));
          const expected = new Set(before);
          for (const m of spec.models) {
            const sdkName = entries[m.name];
            if (sdkName === undefined) continue;
            expected.add(sdkName);
            for (const derived of hints.derivedModelNames(sdkName)) expected.add(derived);
          }
          expect(sorted(names)).toEqual(sorted(expected));
          expect(names.has('GhostDto')).toBe(false);
        }
      }
    });

    it('keeps each symbol and each field of the scope without the overlay', () => {
      for (let seed = 0; seed < 300; seed++) {
        const { spec, entries, baseline } = build(seed);
        const before = scoped(baseline, spec, plainHints);
        const after = scoped(baseline, spec, plainHints, namesOf(entries));
        for (const [name, entry] of Object.entries(before.interfaces)) {
          expect(Object.keys(after.interfaces[name].fields)).toEqual(Object.keys(entry.fields));
        }
        // Each new symbol is the type that the overlay gives a model, with
        // the fields that the model and the type have in common.
        for (const [name, entry] of Object.entries(after.interfaces)) {
          if (before.interfaces[name]) continue;
          const owner = spec.models.find((m) => entries[m.name] === name);
          expect(owner).toBeDefined();
          const shared = Object.keys(baseline.interfaces[name].fields).filter((f) =>
            owner!.fields.some((field) => field.name === f),
          );
          expect(Object.keys(entry.fields)).toEqual(shared);
        }
        expect(after.interfaces).not.toHaveProperty('Handwritten');
        expect(after.interfaces).not.toHaveProperty('GhostDto');
      }
    });

    it('finds no symbol stale between a spec and itself, with an overlay', () => {
      for (let seed = 0; seed < 300; seed++) {
        const { spec, entries, baseline } = build(seed);
        const names: ScopeOverlay = { methodByOperation: new Map(), ...namesOf(entries) };
        expect(detectStaleSymbols(baseline, spec, spec, plainHints, undefined, names, undefined, names)).toEqual([]);
      }
    });
  });
});
