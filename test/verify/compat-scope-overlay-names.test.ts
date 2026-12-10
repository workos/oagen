import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { registerExtractor } from '../../src/compat/extractor-registry.js';
import { nodeHints } from '../../src/compat/language-hints.js';
import { buildOverlayLookup } from '../../src/compat/overlay.js';
import type { ApiInterface, ApiSurface, LanguageHints, OverlayLookup } from '../../src/compat/types.js';
import { reachableSpecOf } from '../../src/engine/generate-files.js';
import { emittedSpecOf } from '../../src/engine/prepare-generation.js';
import type { ApiSpec } from '../../src/ir/types.js';
import { parseSpec } from '../../src/parser/parse.js';
import { buildSdkOverlay, compatScopeSpec, overlaySpec, runCompatCheck } from '../../src/verify/run-compat-check.js';
import type { SdkMode } from '../../src/verify/run-compat-check.js';
import { runStalenessCheck } from '../../src/verify/run-staleness-check.js';

// Follow-up of #825 and of #830.
//
// - `runCompatCheck` and `runStalenessCheck` read the names that the overlay
//   gives the models (`modelNameByIR`). A baseline type with a name of its
//   own is in scope below that name.
// - `buildSdkOverlay` reads the types that a run writes, and no other
//   (`overlaySpec`, `reachableSpecOf`). Before, the overlay of a full run
//   read each model of the document. A model that no operation reads took
//   the SDK type of a model of the run with the same fields.

const LANG = 'scope-names-unit';
const hints: LanguageHints = { ...nodeHints, derivedModelNames: () => [] };
/** The SDK that the next compat check reads. */
let candidate: ApiSurface;
registerExtractor({
  language: LANG,
  hints,
  extract: async () => candidate,
  extractSnapshot: async () => {
    throw new Error('not used');
  },
});

const iface = (name: string, fields: string[]): ApiInterface => ({
  name,
  fields: Object.fromEntries(fields.map((f) => [f, { name: f, type: 'string', optional: false }])),
  extends: [],
});
const surfaceOf = (interfaces: ApiInterface[], classes: ApiSurface['classes'] = {}): ApiSurface => ({
  language: LANG,
  extractedFrom: 'sdk',
  extractedAt: '2026-01-01T00:00:00Z',
  classes,
  interfaces: Object.fromEntries(interfaces.map((i) => [i.name, i])),
  typeAliases: {},
  enums: {},
  exports: {},
});
const entries = (overlay: OverlayLookup): Record<string, string> => Object.fromEntries(overlay.modelNameByIR);

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const ok = (schema: unknown) => ({ '200': { description: 'ok', ...json(schema) } });
const str = { type: 'string' };
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });
const mark = { 'x-public-client': true };
const session = object({ id: str, user_id: str, expires_at: str });

/**
 * `POST /users` sends `CreateUser` and returns `User`, with the mark of a
 * public client. `GET /sessions` returns `Session`, with the mark too.
 * `GET /admin/owners` returns `Owner`, with no mark. `more` gives more
 * components: no operation reads them.
 */
const doc = (
  openapi: string,
  options: { more?: Record<string, unknown>; moreFirst?: boolean; body?: string[]; sessions?: boolean } = {},
) => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    '/users': {
      post: {
        operationId: 'createUser',
        tags: ['Users'],
        ...mark,
        requestBody: json(ref('CreateUser')),
        responses: ok(ref('User')),
      },
    },
    ...(options.sessions === false
      ? {}
      : {
          '/sessions': {
            get: { operationId: 'getSession', tags: ['Sessions'], ...mark, responses: ok(ref('Session')) },
          },
        }),
    '/admin/owners': { get: { operationId: 'getOwner', tags: ['Admin'], responses: ok(ref('Owner')) } },
  },
  components: {
    schemas: {
      ...(options.moreFirst === false ? {} : options.more),
      User: object({ id: str, email: str, name: str }),
      CreateUser: object(
        Object.fromEntries((options.body ?? ['email', 'name', 'password', 'locale']).map((f) => [f, str])),
      ),
      ...(options.sessions === false ? {} : { Session: session }),
      Owner: object({ id: str, name: str, role: str }),
      ...(options.moreFirst === false ? options.more : {}),
    },
  },
});

describe('the compat scope and the overlay read the types that a run writes, below the names of the SDK (follow-up of #825)', () => {
  let tmp: string;
  let count = 0;
  beforeAll(() => {
    tmp = mkdtempSync(join(os.tmpdir(), 'oagen-scope-names-verify-'));
  });
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });
  const parse = async (document: unknown): Promise<ApiSpec> => {
    const file = join(tmp, `spec-${count++}.json`);
    writeFileSync(file, JSON.stringify(document));
    return parseSpec(file);
  };
  /** The spec that the emitter gets, the spec of the scope and the mode, as `verify` makes them. */
  const runOf = (fullSpec: ApiSpec, publicClient: boolean) => {
    const emitted = emittedSpecOf(fullSpec, { publicClient }).spec;
    const mode: SdkMode = publicClient ? { publicClient: true, fullSpec } : {};
    return { emitted, mode, scope: compatScopeSpec(emitted, { publicClient }) };
  };
  const modes = [
    { name: 'a full run', publicClient: false },
    { name: 'a public-client run', publicClient: true },
  ];

  /** The existing SDK: `UserOptions` for `CreateUser`, and `UserSession` for `Session`. */
  const existingSdk = (more: ApiInterface[] = []) =>
    surfaceOf([
      iface('User', ['id', 'email', 'name']),
      iface('UserOptions', ['email', 'name', 'password', 'locale']),
      iface('UserSession', ['id', 'user_id', 'expires_at']),
      ...more,
    ]);

  // The OpenAPI version changes no result of these tests. They run for one version.
  describe.each(['3.1.0'])('OpenAPI %s', (openapi) => {
    describe.each(modes)('runCompatCheck, $name', ({ publicClient }) => {
      const check = async (baseline: ApiSurface, sdk: ApiSurface, withNames = true) => {
        const fullSpec = await parse(doc(openapi));
        const { emitted, mode, scope } = runOf(fullSpec, publicClient);
        const overlay = buildSdkOverlay(baseline, undefined, emitted, hints, mode);
        expect(entries(overlay)).toMatchObject({ CreateUser: 'UserOptions', Session: 'UserSession', User: 'User' });
        candidate = sdk;
        const given = withNames ? overlay : { methodByOperation: overlay.methodByOperation };
        const result = await runCompatCheck(baseline, 'unused', LANG, scope, undefined, undefined, given);
        return {
          passed: result.passed,
          inScope: result.scopedSymbolCount,
          changes: result.diff.changes
            .filter((c) => c.severity !== 'additive')
            .map((c) => `${c.category}: ${c.symbol}`),
        };
      };

      it('passes for an SDK that holds each type of the baseline', async () => {
        const baseline = existingSdk();
        // Before: 1 symbol in scope, `User`.
        expect(await check(baseline, baseline)).toEqual({ passed: true, inScope: 3, changes: [] });
      });

      it('reports a type with a name of the SDK that the SDK lost', async () => {
        const baseline = existingSdk();
        const sdk = surfaceOf([baseline.interfaces.User, baseline.interfaces.UserSession]);
        // Before: the check passed.
        expect(await check(baseline, sdk)).toEqual({
          passed: false,
          inScope: 3,
          changes: [
            'symbol_removed: UserOptions',
            'symbol_removed: UserOptions.email',
            'symbol_removed: UserOptions.name',
            'symbol_removed: UserOptions.password',
            'symbol_removed: UserOptions.locale',
          ],
        });
      });

      it('reports a field of the model that the type lost', async () => {
        const baseline = existingSdk();
        const sdk = existingSdk();
        sdk.interfaces.UserSession = iface('UserSession', ['id', 'user_id']);
        // Before: the check passed.
        expect(await check(baseline, sdk)).toEqual({
          passed: false,
          inScope: 3,
          changes: ['symbol_removed: UserSession.expires_at'],
        });
      });

      it('does not compare a field that the model does not have', async () => {
        const baseline = existingSdk();
        baseline.interfaces.UserOptions.fields.nickname = { name: 'nickname', type: 'string', optional: true };
        expect(await check(baseline, existingSdk())).toEqual({ passed: true, inScope: 3, changes: [] });
      });

      it('keeps the type out of scope for an overlay that holds the methods only, as before', async () => {
        const baseline = existingSdk();
        const sdk = surfaceOf([baseline.interfaces.User]);
        expect(await check(baseline, sdk, false)).toEqual({ passed: true, inScope: 1, changes: [] });
      });

      it('keeps a type of the baseline that no model has out of scope', async () => {
        const baseline = existingSdk([iface('RequestOptions', ['timeout', 'retries', 'headers'])]);
        expect(await check(baseline, existingSdk())).toEqual({ passed: true, inScope: 3, changes: [] });
      });
    });

    describe('runCompatCheck, a public-client run', () => {
      it('does not put the SDK type of a confidential model in scope', async () => {
        // `Owner` is a model of a confidential operation. The existing SDK
        // names its type `OwnerRecord`. The overlay of a public-client run
        // gives that model no entry, so the scope does not hold the type.
        const baseline = existingSdk([iface('OwnerRecord', ['id', 'name', 'role'])]);
        const fullSpec = await parse(doc(openapi));
        const full = runOf(fullSpec, false);
        expect(entries(buildSdkOverlay(baseline, undefined, full.emitted, hints, full.mode))).toMatchObject({
          Owner: 'OwnerRecord',
        });
        const { emitted, mode, scope } = runOf(fullSpec, true);
        const overlay = buildSdkOverlay(baseline, undefined, emitted, hints, mode);
        expect(entries(overlay)).not.toHaveProperty('Owner');
        candidate = existingSdk();
        const result = await runCompatCheck(baseline, 'unused', LANG, scope, undefined, undefined, overlay);
        expect(result.passed).toBe(true);
        expect(result.scopedSymbolCount).toBe(3);
        // The full run holds the type, and reports it.
        const fullOverlay = buildSdkOverlay(baseline, undefined, full.emitted, hints, full.mode);
        const fullResult = await runCompatCheck(
          baseline,
          'unused',
          LANG,
          full.scope,
          undefined,
          undefined,
          fullOverlay,
        );
        expect(fullResult.scopedSymbolCount).toBe(4);
        expect(fullResult.diff.changes.filter((c) => c.severity === 'breaking').map((c) => c.symbol)).toContain(
          'OwnerRecord',
        );
      });
    });

    describe.each(modes)('runStalenessCheck, $name', ({ publicClient }) => {
      const stale = async (oldDoc: unknown, newDoc: unknown, baseline: ApiSurface, withOld = true) => {
        const older = runOf(await parse(oldDoc), publicClient);
        const newer = runOf(await parse(newDoc), publicClient);
        const overlay = buildSdkOverlay(baseline, undefined, newer.emitted, hints, newer.mode);
        const oldOverlay = buildSdkOverlay(baseline, undefined, older.emitted, hints, older.mode);
        return runStalenessCheck(
          baseline,
          older.scope,
          newer.scope,
          LANG,
          undefined,
          overlay,
          undefined,
          withOld ? oldOverlay : undefined,
        ).violations.map((v) => v.message);
      };

      it('finds a field of a type with a name of the SDK stale', async () => {
        // Before: no stale symbol.
        expect(await stale(doc(openapi), doc(openapi, { body: ['email', 'name', 'password'] }), existingSdk())).toEqual(
          ['Field "UserOptions.locale" is no longer defined in the OpenAPI spec'],
        );
      });

      it('finds a type with a name of the SDK stale when its model left the spec', async () => {
        // Before: no stale symbol.
        expect(await stale(doc(openapi), doc(openapi, { sessions: false }), existingSdk())).toEqual([
          'Interface "UserSession" is no longer defined in the OpenAPI spec',
        ]);
        // Without the overlay of the old spec, the type has no model.
        expect(await stale(doc(openapi), doc(openapi, { sessions: false }), existingSdk(), false)).toEqual([]);
      });

      it('finds no stale symbol between a spec and itself', async () => {
        expect(await stale(doc(openapi), doc(openapi), existingSdk())).toEqual([]);
      });
    });

    describe('overlaySpec', () => {
      it('is the spec itself when the run writes each type of it', async () => {
        const fullSpec = await parse(doc(openapi));
        expect(overlaySpec(fullSpec, {})).toBe(fullSpec);
        expect(overlaySpec(fullSpec, { publicClient: false })).toBe(fullSpec);
      });

      it('does not hold a type that the full run does not write', async () => {
        const fullSpec = await parse(
          doc(openapi, { more: { DraftSession: session, Unused: { type: 'string', enum: ['a', 'b'] } } }),
        );
        expect(fullSpec.models.map((m) => m.name)).toContain('DraftSession');
        expect(fullSpec.enums.map((e) => e.name)).toContain('Unused');
        // Before: the spec itself, with the two types.
        const written = overlaySpec(fullSpec, {});
        expect(written.models.map((m) => m.name).sort()).toEqual(['CreateUser', 'Owner', 'Session', 'User']);
        expect(written.enums).toEqual([]);
        // The engine gives the emitter the same types.
        expect(written).toEqual(reachableSpecOf(fullSpec, {}));
        expect(written.services).toBe(fullSpec.services);
      });

      it('is the spec of the compat scope for a public-client run, as before', async () => {
        const fullSpec = await parse(doc(openapi, { more: { DraftSession: session } }));
        const { emitted } = runOf(fullSpec, true);
        const written = overlaySpec(emitted, { publicClient: true });
        expect(written).toEqual(compatScopeSpec(emitted, { publicClient: true }));
        expect(written.models.map((m) => m.name).sort()).toEqual(['CreateUser', 'Session', 'User']);
      });
    });

    describe.each(modes)('buildSdkOverlay, $name', ({ publicClient }) => {
      const overlayOf = async (document: unknown, baseline: ApiSurface) => {
        const { emitted, mode } = runOf(await parse(document), publicClient);
        return entries(buildSdkOverlay(baseline, undefined, emitted, hints, mode));
      };
      const baseline = surfaceOf([
        iface('User', ['id', 'email', 'name']),
        iface('UserSession', ['id', 'user_id', 'expires_at']),
      ]);

      it.each([true, false])(
        'gives no SDK type to a model that no operation reads, with that model first: %s',
        async (moreFirst) => {
          // `DraftSession` has the fields of `Session`. Before, with
          // `DraftSession` first: {"DraftSession":"UserSession","User":"User"}
          // in a full run, and {"User":"User"} in a public-client run.
          const document = doc(openapi, { more: { DraftSession: session }, moreFirst });
          expect(await overlayOf(document, baseline)).toEqual({ Session: 'UserSession', User: 'User' });
          // The oracle: the document without the component.
          expect(await overlayOf(document, baseline)).toEqual(await overlayOf(doc(openapi), baseline));
        },
      );

      it('gives a model the SDK type of an operation when a model that no operation reads has that name', async () => {
        // The document has a component `UserSession`, and no operation
        // reads it. Before, that component kept the SDK type of its name.
        const document = doc(openapi, { more: { UserSession: object({ id: str, note: str }) } });
        expect(await overlayOf(document, baseline)).toEqual({ Session: 'UserSession', User: 'User' });
      });

      it('gives a model the SDK type when an enum that no operation reads has that name', async () => {
        const document = doc(openapi, { more: { UserSession: { type: 'string', enum: ['a', 'b'] } } });
        expect(await overlayOf(document, baseline)).toEqual({ Session: 'UserSession', User: 'User' });
      });

      it('gives a model that no operation reads no entry of its own name', async () => {
        const withDraft = surfaceOf([...Object.values(baseline.interfaces), iface('DraftSession', ['id', 'user_id'])]);
        const document = doc(openapi, { more: { DraftSession: session } });
        // Before, in a full run: {"DraftSession":"DraftSession", ...}.
        expect(await overlayOf(document, withDraft)).toEqual({ Session: 'UserSession', User: 'User' });
      });
    });

    describe('buildSdkOverlay', () => {
      it('is buildOverlayLookup of the types that the full run writes, with no option', async () => {
        const fullSpec = await parse(doc(openapi, { more: { DraftSession: session } }));
        const baseline = existingSdk();
        const overlay = buildSdkOverlay(baseline, undefined, fullSpec, hints, {});
        expect(entries(overlay)).toEqual(
          entries(buildOverlayLookup(baseline, undefined, reachableSpecOf(fullSpec, {}), hints)),
        );
        // Before: the overlay of the spec itself.
        expect(entries(buildOverlayLookup(baseline, undefined, fullSpec, hints))).toEqual({
          CreateUser: 'UserOptions',
          DraftSession: 'UserSession',
          User: 'User',
        });
        expect(entries(overlay)).toEqual({ CreateUser: 'UserOptions', Session: 'UserSession', User: 'User' });
      });

      it('lets a discriminated model that no operation reads take part in a full run, and not in a public-client run', async () => {
        // A full run writes each discriminated model. `SessionEvent` has
        // the fields of the SDK type and it is first, so it takes the type
        // in a full run. A public-client run does not write it, but the full
        // run does: it takes part in the match of the two runs.
        const event = object({ object: { type: 'string', enum: ['session'] }, id: str, user_id: str, expires_at: str });
        const fullSpec = await parse(doc(openapi, { more: { SessionEvent: event } }));
        const baseline = surfaceOf([iface('UserSession', ['id', 'user_id', 'expires_at', 'object'])]);
        const full = runOf(fullSpec, false);
        expect(overlaySpec(full.emitted, full.mode).models.map((m) => m.name)).toContain('SessionEvent');
        expect(entries(buildSdkOverlay(baseline, undefined, full.emitted, hints, full.mode))).toEqual({
          SessionEvent: 'UserSession',
        });
        const pub = runOf(fullSpec, true);
        expect(overlaySpec(pub.emitted, pub.mode).models.map((m) => m.name)).not.toContain('SessionEvent');
        expect(entries(buildSdkOverlay(baseline, undefined, pub.emitted, hints, pub.mode))).toEqual({});
      });

      it('lets a model of a confidential operation take part in a public-client run, as before', async () => {
        // `Owner` has the fields of the SDK type `Member`, and `Session`
        // does not. With `OwnerSession` (a model that a confidential
        // operation reads, with the fields of `Session`) the type
        // `UserSession` stays with the first of the two in the document.
        const document = doc(openapi);
        const confidential = {
          ...document,
          paths: {
            '/admin/sessions': {
              get: { operationId: 'getOwnerSession', tags: ['Admin'], responses: ok(ref('OwnerSession')) },
            },
            ...document.paths,
          },
          components: { schemas: { OwnerSession: session, ...document.components.schemas } },
        };
        const fullSpec = await parse(confidential);
        const baseline = surfaceOf([iface('UserSession', ['id', 'user_id', 'expires_at'])]);
        const full = runOf(fullSpec, false);
        expect(entries(buildSdkOverlay(baseline, undefined, full.emitted, hints, full.mode))).toEqual({
          OwnerSession: 'UserSession',
        });
        const pub = runOf(fullSpec, true);
        expect(entries(buildSdkOverlay(baseline, undefined, pub.emitted, hints, pub.mode))).toEqual({});
      });

      it('lets each model of the surface take part in a public-client run without mode.fullSpec, as before', async () => {
        // A caller that does not give the full spec: the function cannot
        // tell a model that no run writes from a confidential model.
        const fullSpec = await parse(doc(openapi, { more: { DraftSession: session } }));
        const { emitted } = runOf(fullSpec, true);
        const baseline = surfaceOf([iface('UserSession', ['id', 'user_id', 'expires_at'])]);
        expect(entries(buildSdkOverlay(baseline, undefined, emitted, hints, { publicClient: true }))).toEqual({});
        expect(entries(buildSdkOverlay(baseline, undefined, emitted, hints, { publicClient: true, fullSpec }))).toEqual(
          {
            Session: 'UserSession',
          },
        );
      });

      it('gives the same overlay with and without mode.fullSpec when the document has no such model', async () => {
        const fullSpec = await parse(doc(openapi));
        const { emitted } = runOf(fullSpec, true);
        const baseline = existingSdk();
        const mode = { publicClient: true, publicClientOmitFields: ['password'] };
        expect(entries(buildSdkOverlay(baseline, undefined, emitted, hints, { ...mode, fullSpec }))).toEqual(
          entries(buildSdkOverlay(baseline, undefined, emitted, hints, mode)),
        );
      });
    });
  });

  describe('each document of a family of generated documents', () => {
    // Components with fields from a small pool, so that some of them have
    // the same fields. Some components have a reader with the mark, some
    // have a reader without it, and some have no reader. The existing SDK
    // has a type with a name of its own for each component.
    const random = (seed: number) => () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pool = ['id', 'name', 'email', 'note', 'team', 'url'];
    const build = (seed: number, openapi: string) => {
      const next = random(seed + 7);
      const pick = (n: number) => Math.floor(next() * n);
      const componentCount = 3 + pick(5);
      const schemas: Record<string, unknown> = {};
      const paths: Record<string, unknown> = {};
      const types: ApiInterface[] = [];
      for (let i = 0; i < componentCount; i++) {
        const name = `Thing${i}`;
        const start = pick(3);
        const fields = pool.slice(start, start + 3 + pick(2));
        // A model with a literal `object` is a discriminated model: a full run writes it.
        const discriminated = next() < 0.15;
        schemas[name] = object({
          ...(discriminated ? { object: { type: 'string', enum: [name] } } : {}),
          ...Object.fromEntries(fields.map((f) => [f, str])),
        });
        const reader = pick(3);
        if (reader < 2) {
          paths[`/things${i}`] = {
            get: {
              operationId: `getThing${i}`,
              tags: ['Things'],
              ...(reader === 0 ? mark : {}),
              responses: ok(ref(name)),
            },
          };
        }
        // The SDK names the type in its own way, or as the component.
        if (next() < 0.8) types.push(iface(next() < 0.8 ? `Thing${i}Dto` : name, fields));
      }
      if (Object.keys(paths).length === 0) {
        paths['/things0'] = {
          get: { operationId: 'getThing0', tags: ['Things'], ...mark, responses: ok(ref('Thing0')) },
        };
      }
      const document = { openapi, info: { title: 'Generated', version: '1.0.0' }, paths, components: { schemas } };
      return { document, baseline: surfaceOf(types) };
    };

    // The OpenAPI version changes no result of these tests. They run for one version.
    it.each(['3.1.0'])(
      'gives the overlay of the document without the components that no run writes, OpenAPI %s',
      async (openapi) => {
        let withUnwritten = 0;
        for (let seed = 0; seed < 60; seed++) {
          const { document, baseline } = build(seed, openapi);
          const fullSpec = await parse(document);
          const fullWritten = new Set(reachableSpecOf(fullSpec, {}).models.map((m) => m.name));
          for (const publicClient of [false, true]) {
            const { emitted, mode } = runOf(fullSpec, publicClient);
            const overlay = buildSdkOverlay(baseline, undefined, emitted, hints, mode);
            const written = new Set(overlaySpec(emitted, mode).models.map((m) => m.name));
            // Only a model that the run writes has an entry, and one SDK type goes to one model.
            for (const name of overlay.modelNameByIR.keys()) expect(written.has(name)).toBe(true);
            const sdkNames = [...overlay.modelNameByIR.values()];
            expect(new Set(sdkNames).size).toBe(sdkNames.length);

            // The oracle: the same document without the components that no
            // run writes. The full run writes the types of `fullWritten`,
            // and the public-client run writes a part of them.
            const kept = Object.fromEntries(
              Object.entries(document.components.schemas).filter(([name]) => fullWritten.has(name)),
            );
            if (Object.keys(kept).length < Object.keys(document.components.schemas).length) withUnwritten++;
            const oracleSpec = await parse({ ...document, components: { schemas: kept } });
            const oracle = runOf(oracleSpec, publicClient);
            expect(entries(overlay)).toEqual(
              entries(buildSdkOverlay(baseline, undefined, oracle.emitted, hints, oracle.mode)),
            );
          }
        }
        // The family holds documents with such a component.
        expect(withUnwritten).toBeGreaterThan(20);
      },
      60_000,
    );
  });
});
