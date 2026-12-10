import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { validateSplitTargets, type OperationHint } from '../../src/ir/operation-hints.js';
import { matchSplitTarget } from '../../src/ir/split-target.js';
import { splitTargetNamesOf, toPublicClientSurface } from '../../src/ir/public-client.js';
import type { ApiSpec, Operation } from '../../src/ir/types.js';
import { parseSpec } from '../../src/parser/parse.js';

// Follow-up of #823. No step checked the `targetVariant` of a `split` wrapper
// against the variants of the request body of its operation. A wrapper that
// names no variant (a typing error) was kept in a full run and dropped from a
// narrowed operation of a public-client run, with no message in either.
// `validateSplitTargets` now stops the run on such a wrapper, and the message
// names the operation, the wrapper and the variants of the body.

const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const VERSIONS = ['3.0.3', '3.1.0'];
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'];

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { [JSON_TYPE]: { schema } } });
const form = (schema: unknown) => ({ content: { [FORM_TYPE]: { schema } } });
const ok = (schema: unknown) => ({ '200': { description: 'ok', ...json(schema) } });
const str = { type: 'string' };
const object = (properties: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...more,
});
const grant = (value: string, more: Record<string, unknown> = {}) =>
  object(
    { client_secret: str, grant_type: { type: 'string', enum: [value] } },
    { required: ['client_secret', 'grant_type'], ...more },
  );
const PUBLIC = { 'x-public-client': true };
const oas31 = (openapi: string): boolean => openapi.startsWith('3.1');

interface DocOptions {
  /** How the two token operations write the request body. The default is a `$ref` to `Grant`. */
  body?: (openapi: string) => unknown;
  /** More components, and components that replace one of the document. */
  schemas?: Record<string, unknown>;
  /** The response of `POST /token/exchange`. The default is `Grant`. */
  exchangeResponse?: unknown;
}

/**
 * The document of #808, with one more public service and one confidential
 * service. `POST /token` carries the mark and sends each variant of `Grant`.
 * `POST /token/exchange` is kept through `CodeGrant`, and returns `Grant`.
 * `POST /admin/token` and `GET /admin/owners` carry no mark.
 */
const doc =
  (opts: DocOptions = {}) =>
  (openapi: string) => {
    const body = opts.body ? opts.body(openapi) : json(ref('Grant'));
    return {
      openapi,
      info: { title: 'Repro', version: '1.0.0' },
      paths: {
        '/token': {
          post: {
            operationId: 'createToken',
            tags: ['Tokens'],
            ...PUBLIC,
            requestBody: body,
            responses: ok(ref('Token')),
          },
        },
        '/token/exchange': {
          post: {
            operationId: 'exchangeToken',
            tags: ['Tokens'],
            requestBody: body,
            responses: ok(opts.exchangeResponse ?? ref('Grant')),
          },
        },
        '/admin/token': {
          post: {
            operationId: 'adminToken',
            tags: ['Admin'],
            requestBody: json(ref('AdminGrant')),
            responses: ok(ref('Token')),
          },
        },
        '/sessions': {
          get: {
            operationId: 'listSessions',
            tags: ['Sessions'],
            ...PUBLIC,
            responses: ok({ type: 'array', items: ref('Session') }),
          },
        },
      },
      components: {
        schemas: {
          CodeGrant: grant('code', PUBLIC),
          PasswordGrant: grant('password'),
          Grant: { oneOf: [ref('PasswordGrant'), ref('CodeGrant')] },
          AdminGrant: { oneOf: [ref('PasswordGrant'), ref('Owner')] },
          Token: object({ access_token: str }),
          Session: object({ id: str }),
          Owner: object({ id: str, client_secret: str }),
          ...opts.schemas,
        },
      },
    };
  };

const TOKEN = 'POST /token';
const EXCHANGE = 'POST /token/exchange';
const ADMIN = 'POST /admin/token';
const SESSIONS = 'GET /sessions';

const split = (...targets: [string, unknown][]): OperationHint => ({
  split: targets.map(([name, targetVariant]) => ({ name, targetVariant: targetVariant as string })),
});
const errorOf = (run: () => void): string => {
  try {
    run();
  } catch (err) {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
  return 'no error';
};
const operationOf = (spec: ApiSpec, key: string): Operation => {
  const found = spec.services
    .flatMap((service) => service.operations)
    .find((op) => `${op.httpMethod.toUpperCase()} ${op.path}` === key);
  if (!found) throw new Error(`no operation ${key}`);
  return found;
};
const targetsOf = (spec: ApiSpec, key: string): string[] =>
  splitTargetNamesOf(operationOf(spec, key), new Map(spec.models.map((m) => [m.name, m])));

describe('#g21 the check of the split targets', () => {
  let tmp: string;
  let files = 0;

  beforeAll(() => {
    tmp = mkdtempSync(join(os.tmpdir(), 'oagen-split-target-check-ir-'));
  });

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const parse = async (build: (openapi: string) => unknown, openapi: string): Promise<ApiSpec> => {
    const file = join(tmp, `spec-${(files += 1)}.json`);
    writeFileSync(file, JSON.stringify(build(openapi)));
    return parseSpec(file);
  };

  describe('matchSplitTarget: the name that a targetVariant names', () => {
    const names = ['PasswordGrant', 'MfaTotpRequest', 'CodeGrant', 'Codegrant'];

    it('gives a name that is written as the target', () => {
      expect(matchSplitTarget('PasswordGrant', names)).toBe('PasswordGrant');
      expect(matchSplitTarget('CodeGrant', names)).toBe('CodeGrant');
      expect(matchSplitTarget('Codegrant', names)).toBe('Codegrant');
    });

    it('gives the one name that differs from the target only in case', () => {
      // A naming policy keeps the acronym, and the IR name does not (#131).
      expect(matchSplitTarget('MFATotpRequest', names)).toBe('MfaTotpRequest');
      expect(matchSplitTarget('passwordgrant', names)).toBe('PasswordGrant');
    });

    it('gives no name when two names differ from the target only in case', () => {
      expect(matchSplitTarget('codegrant', names)).toBeUndefined();
      expect(matchSplitTarget('CODEGRANT', names)).toBeUndefined();
    });

    it('gives no name for a target that names none, and for a target that is not a string', () => {
      expect(matchSplitTarget('Nope', names)).toBeUndefined();
      expect(matchSplitTarget('PasswordGran', names)).toBeUndefined();
      expect(matchSplitTarget('', names)).toBeUndefined();
      expect(matchSplitTarget(undefined, names)).toBeUndefined();
      expect(matchSplitTarget(null, names)).toBeUndefined();
      expect(matchSplitTarget(7, names)).toBeUndefined();
      expect(matchSplitTarget('PasswordGrant', [])).toBeUndefined();
    });
  });

  describe.each(VERSIONS)('splitTargetNamesOf: the variants of a request body, OpenAPI %s', (openapi) => {
    const grants = [ref('PasswordGrant'), ref('CodeGrant')];
    const formGrants = {
      FormGrant: { oneOf: [ref('DeviceGrant'), ref('CodeGrant')] },
      DeviceGrant: grant('device', PUBLIC),
    };

    it.each<[string, DocOptions, string[]]>([
      ['a $ref to a oneOf component', {}, ['PasswordGrant', 'CodeGrant']],
      ['an inline oneOf', { body: () => json({ oneOf: grants }) }, ['PasswordGrant', 'CodeGrant']],
      ['an inline anyOf', { body: () => json({ anyOf: grants }) }, ['PasswordGrant', 'CodeGrant']],
      ['an anyOf component', { schemas: { Grant: { anyOf: grants } } }, ['PasswordGrant', 'CodeGrant']],
      [
        'a nullable inline union',
        {
          body: (version) =>
            json(oas31(version) ? { oneOf: [...grants, { type: 'null' }] } : { nullable: true, oneOf: grants }),
        },
        ['PasswordGrant', 'CodeGrant'],
      ],
      [
        'a nullable $ref to the component',
        {
          body: (version) =>
            json(
              oas31(version) ? { oneOf: [ref('Grant'), { type: 'null' }] } : { nullable: true, allOf: [ref('Grant')] },
            ),
        },
        ['PasswordGrant', 'CodeGrant'],
      ],
      [
        'a discriminator with a mapping',
        {
          schemas: {
            Grant: {
              oneOf: grants,
              discriminator: {
                propertyName: 'grant_type',
                mapping: { password: '#/components/schemas/PasswordGrant', code: '#/components/schemas/CodeGrant' },
              },
            },
          },
        },
        ['PasswordGrant', 'CodeGrant'],
      ],
      [
        'a discriminator without a mapping',
        { schemas: { Grant: { oneOf: grants, discriminator: { propertyName: 'grant_type' } } } },
        ['PasswordGrant', 'CodeGrant'],
      ],
      [
        'two media types that send one component',
        { body: () => ({ content: { ...json(ref('Grant')).content, ...form(ref('Grant')).content } }) },
        ['PasswordGrant', 'CodeGrant'],
      ],
      [
        'two media types that send two components',
        {
          body: () => ({ content: { ...json(ref('Grant')).content, ...form(ref('FormGrant')).content } }),
          schemas: formGrants,
        },
        ['PasswordGrant', 'CodeGrant', 'DeviceGrant'],
      ],
      [
        'the two media types in the other order',
        {
          body: () => ({ content: { ...form(ref('FormGrant')).content, ...json(ref('Grant')).content } }),
          schemas: formGrants,
        },
        ['PasswordGrant', 'CodeGrant', 'DeviceGrant'],
      ],
      [
        'a union in JSON and one model in the form',
        { body: () => ({ content: { ...json(ref('Grant')).content, ...form(ref('Owner')).content } }) },
        ['PasswordGrant', 'CodeGrant', 'Owner'],
      ],
      [
        'a variant that is a union component: its name and its variants',
        {
          schemas: {
            Grant: { oneOf: [ref('PasswordGrant'), ref('SocialGrant')] },
            SocialGrant: { oneOf: [ref('GithubGrant'), ref('CodeGrant')], ...PUBLIC },
            GithubGrant: grant('github'),
          },
        },
        ['PasswordGrant', 'SocialGrant', 'GithubGrant', 'CodeGrant'],
      ],
      [
        'a union component that names itself',
        { schemas: { Grant: { oneOf: [...grants, ref('Grant')] } } },
        ['PasswordGrant', 'CodeGrant', 'Grant'],
      ],
      [
        'two union components that name each other',
        {
          schemas: {
            Grant: { oneOf: [ref('CodeGrant'), ref('OtherGrant')] },
            OtherGrant: { oneOf: [ref('PasswordGrant'), ref('Grant')] },
          },
        },
        ['CodeGrant', 'OtherGrant', 'PasswordGrant', 'Grant'],
      ],
      ['a union of a model and a string', { body: () => json({ oneOf: [ref('CodeGrant'), str] }) }, ['CodeGrant']],
      ['one model that is not a union', { body: () => json(ref('Owner')) }, ['Owner']],
      ['an array of the component', { body: () => json({ type: 'array', items: ref('Grant') }) }, []],
      ['a string', { body: () => json(str) }, []],
      ['a union of two primitives', { body: () => json({ oneOf: [str, { type: 'integer' }] }) }, []],
      ['a oneOf component with no variant', { schemas: { Grant: { oneOf: [] } } }, []],
    ])('reads %s', async (_name, options, names) => {
      const spec = await parse(doc(options), openapi);

      expect(targetsOf(spec, TOKEN).sort()).toEqual([...names].sort());
      expect(targetsOf(spec, EXCHANGE).sort()).toEqual([...names].sort());
      // The other operations of the document do not change.
      expect(targetsOf(spec, ADMIN)).toEqual(['PasswordGrant', 'Owner']);
      expect(targetsOf(spec, SESSIONS)).toEqual([]);
    });

    it('reads the model that the parser makes for each inline object variant', async () => {
      const spec = await parse(
        doc({ body: () => json({ oneOf: [grant('password'), grant('code', PUBLIC)] }) }),
        openapi,
      );

      // The parser names the models. Each name is a model of the spec, and the two operations have two each.
      const names = new Set(spec.models.map((m) => m.name));
      for (const key of [TOKEN, EXCHANGE]) {
        const targets = targetsOf(spec, key);
        expect(targets).toHaveLength(2);
        expect(targets.every((name) => names.has(name))).toBe(true);
      }
    });

    it('reads the copies as the variants of the bodies of a public-client surface', async () => {
      const full = await parse(doc(), openapi);
      const plain = toPublicClientSurface(full, undefined).spec;
      const stripped = toPublicClientSurface(full, undefined, { omitFields: ['client_secret'] }).spec;

      // No field is omitted: only the narrowed operation sends a copy, and that copy has the variant as written.
      expect(targetsOf(plain, TOKEN)).toEqual(['PasswordGrant', 'CodeGrant']);
      expect(targetsOf(plain, EXCHANGE)).toEqual(['CodeGrant']);
      // `client_secret` is omitted: each body sends the copies of its variants.
      expect(targetsOf(stripped, TOKEN)).toEqual(['PasswordGrantPublicClient', 'CodeGrantPublicClient']);
      expect(targetsOf(stripped, EXCHANGE)).toEqual(['CodeGrantPublicClient']);
    });
  });

  describe.each(ONE_VERSION)('validateSplitTargets, OpenAPI %s', (openapi) => {
    const SECRET_FIELDS = { omitFields: ['client_secret'] };
    let full: ApiSpec;

    beforeAll(async () => {
      full = await parse(doc(), openapi);
    });

    it('stops on a wrapper that names no variant, and names the operation, the wrapper and the variants', () => {
      const hints = { [TOKEN]: split(['create_code', 'CodeGrant'], ['create_nope', 'Nope']) };

      expect(errorOf(() => validateSplitTargets(hints, full))).toMatchInlineSnapshot(
        `"ConfigError: operationHints: unknown targetVariant "Nope" for the split wrapper "create_nope" of "POST /token". A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). The request body of "POST /token" has the variants: PasswordGrant, CodeGrant."`,
      );
    });

    it('throws an Error with the name ConfigError, as validateModelHints does', () => {
      let thrown: unknown;
      try {
        validateSplitTargets({ [TOKEN]: split(['create_nope', 'Nope']) }, full);
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).name).toBe('ConfigError');
    });

    it.each<[string, string, unknown]>([
      ['a model that is a variant of another operation', ADMIN, 'CodeGrant'],
      ['the union component of the body', TOKEN, 'Grant'],
      ['the response model', TOKEN, 'Token'],
      ['a model that no operation reads', EXCHANGE, 'Session'],
      ['a name with one more letter', EXCHANGE, 'CodeGrants'],
      ['an empty name', EXCHANGE, ''],
      ['the name of a copy, in a run that makes none', EXCHANGE, 'CodeGrantPublicClient'],
    ])('stops on %s', (_name, key, target) => {
      const error = errorOf(() => validateSplitTargets({ [key]: split(['wrapped', target]) }, full));

      expect(error).toContain(`unknown targetVariant "${target}" for the split wrapper "wrapped" of "${key}".`);
      expect(error).toContain(
        key === ADMIN
          ? 'The request body of "POST /admin/token" has the variants: PasswordGrant, Owner.'
          : `The request body of "${key}" has the variants: PasswordGrant, CodeGrant.`,
      );
    });

    it('stops on a wrapper with no targetVariant, and on one that is not a string', () => {
      expect(errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', undefined]) }, full))).toContain(
        'unknown targetVariant undefined for the split wrapper "wrapped" of "POST /token".',
      );
      expect(errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', 7]) }, full))).toContain(
        'unknown targetVariant 7 for the split wrapper "wrapped" of "POST /token".',
      );
    });

    it('stops on a wrapper of an operation with no request body', () => {
      expect(
        errorOf(() => validateSplitTargets({ [SESSIONS]: split(['wrapped', 'Session']) }, full)),
      ).toMatchInlineSnapshot(
        `"ConfigError: operationHints: unknown targetVariant "Session" for the split wrapper "wrapped" of "GET /sessions". A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). "GET /sessions" has no request body, so a split wrapper has no variant to name."`,
      );
    });

    it.each<[string, DocOptions]>([
      ['an array of the component', { body: () => json({ type: 'array', items: ref('Grant') }) }],
      ['a string', { body: () => json(str) }],
      ['a union of two primitives', { body: () => json({ oneOf: [str, { type: 'integer' }] }) }],
      ['a oneOf component with no variant', { schemas: { Grant: { oneOf: [] } } }],
    ])('stops on a wrapper of an operation whose body is %s', async (_name, options) => {
      const spec = await parse(doc(options), openapi);

      expect(errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', 'CodeGrant']) }, spec))).toBe(
        'ConfigError: operationHints: unknown targetVariant "CodeGrant" for the split wrapper "wrapped" of "POST /token". ' +
          'A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). ' +
          'The request body of "POST /token" has no variant that is a model, so a split wrapper has no variant to name.',
      );
    });

    it('stops on the first wrapper that names no variant, in the order of the config', () => {
      const first = { [EXCHANGE]: split(['a', 'Nope1'], ['b', 'Nope2']), [TOKEN]: split(['c', 'Nope3']) };
      const second = { [TOKEN]: split(['c', 'Nope3']), [EXCHANGE]: split(['a', 'Nope1'], ['b', 'Nope2']) };

      expect(errorOf(() => validateSplitTargets(first, full))).toContain('unknown targetVariant "Nope1"');
      expect(errorOf(() => validateSplitTargets(second, full))).toContain('unknown targetVariant "Nope3"');
    });

    it('passes each wrapper that names a variant of the body of its operation', () => {
      const hints: Record<string, OperationHint> = {
        [TOKEN]: {
          ...split(['create_password', 'PasswordGrant'], ['create_code', 'CodeGrant']),
          name: 'create',
          defaults: { client_secret: 'none' },
          inferFromClient: ['client_secret'],
        },
        [EXCHANGE]: split(['exchange_password', 'PasswordGrant'], ['exchange_code', 'CodeGrant']),
        [ADMIN]: split(['admin_password', 'PasswordGrant'], ['admin_owner', 'Owner']),
        [SESSIONS]: { name: 'list_all' },
      };

      expect(errorOf(() => validateSplitTargets(hints, full))).toBe('no error');
    });

    it('passes a name that differs from one variant only in case, and stops when two variants differ only in case', async () => {
      expect(errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', 'CODEGrant']) }, full))).toBe('no error');
      expect(errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', 'passwordgrant']) }, full))).toBe(
        'no error',
      );

      const twoCases = await parse(
        doc({
          schemas: {
            Grant: { oneOf: [ref('PasswordGrant'), ref('CodeGrant'), ref('Codegrant')] },
            Codegrant: grant('code2'),
          },
        }),
        openapi,
      );
      const check = (target: string) =>
        errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', target]) }, twoCases));
      expect(check('CodeGrant')).toBe('no error');
      expect(check('Codegrant')).toBe('no error');
      expect(check('codegrant')).toContain(
        'unknown targetVariant "codegrant" for the split wrapper "wrapped" of "POST /token".',
      );
      expect(check('codegrant')).toContain('has the variants: PasswordGrant, CodeGrant, Codegrant.');
    });

    it('passes each model of the spec for a body that is one model: the IR holds no variant for it', async () => {
      const spec = await parse(doc({ body: () => json(ref('Owner')), exchangeResponse: ref('Owner') }), openapi);
      const check = (target: string) =>
        errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', target]) }, spec));

      // The body is the model `Owner`. The IR cannot tell a variant of such a
      // body from another model, so only a name that is no model stops the run.
      expect(check('Owner')).toBe('no error');
      expect(check('Token')).toBe('no error');
      expect(check('owner')).toBe('no error');
      expect(check('Nope')).toBe(
        'ConfigError: operationHints: unknown targetVariant "Nope" for the split wrapper "wrapped" of "POST /token". ' +
          'A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). ' +
          'The request body of "POST /token" is the model Owner, and the IR holds no variant for a body that is one model. ' +
          'A split wrapper of "POST /token" can name each model of the spec.',
      );
      // A body that is a union keeps the strict rule, in the same document.
      expect(errorOf(() => validateSplitTargets({ [ADMIN]: split(['wrapped', 'Token']) }, spec))).toContain(
        'The request body of "POST /admin/token" has the variants: PasswordGrant, Owner.',
      );
    });

    describe('a union that the parser reads as one object model', () => {
      const mapping = { cat: '#/components/schemas/Cat', dog: '#/components/schemas/Dog' };
      const pets = [ref('Cat'), ref('Dog')];
      const composed = (pet: unknown) =>
        doc({
          body: () => json(ref('Pet')),
          exchangeResponse: ref('Token'),
          schemas: {
            Base: object({ id: str }),
            Cat: object({ kind: str, lives: { type: 'integer' } }),
            Dog: object({ kind: str, bark: str }),
            Pet: pet,
          },
        });

      it.each<[string, unknown]>([
        [
          'allOf [Base, { oneOf }] with a discriminator and a mapping',
          { allOf: [ref('Base'), { oneOf: pets }], discriminator: { propertyName: 'kind', mapping } },
        ],
        [
          'allOf [Base, { oneOf }] with a discriminator and no mapping',
          { allOf: [ref('Base'), { oneOf: pets }], discriminator: { propertyName: 'kind' } },
        ],
        ['allOf [Base, { oneOf }] with no discriminator', { allOf: [ref('Base'), { oneOf: pets }] }],
        [
          'allOf [Base, { oneOf, discriminator }]',
          { allOf: [ref('Base'), { oneOf: pets, discriminator: { propertyName: 'kind', mapping } }] },
        ],
        [
          'properties beside oneOf, with a mapping',
          { type: 'object', properties: { name: str }, oneOf: pets, discriminator: { propertyName: 'kind', mapping } },
        ],
        ['properties beside oneOf, with no discriminator', { type: 'object', properties: { name: str }, oneOf: pets }],
        [
          'oneOf beside allOf, with a mapping',
          { oneOf: pets, allOf: [ref('Base')], discriminator: { propertyName: 'kind', mapping } },
        ],
        ['oneOf beside allOf, with no discriminator', { oneOf: pets, allOf: [ref('Base')] }],
      ])('passes a wrapper for each variant of %s', async (_name, pet) => {
        const spec = await parse(composed(pet), openapi);
        const model = spec.models.find((m) => m.name === 'Pet')!;
        const hints = { [TOKEN]: split(['create_cat', 'Cat'], ['create_dog', 'Dog']) };

        // The IR holds `Pet` as one model with no variant. The variants of the
        // document are in a mapping, or the model has their fields only.
        expect(model.variants).toBeUndefined();
        expect(targetsOf(spec, TOKEN)).toEqual(['Pet']);
        // Before, the check accepted `Pet` only, and stopped a config that a full run writes.
        expect(errorOf(() => validateSplitTargets(hints, spec))).toBe('no error');
        const surface = toPublicClientSurface(spec, hints, SECRET_FIELDS);
        expect(errorOf(() => validateSplitTargets(hints, spec, surface.spec))).toBe('no error');
        // The operation carries the mark, so the run keeps the two wrappers.
        expect(surface.operationHints?.[TOKEN].split?.map((s) => s.targetVariant)).toEqual(['Cat', 'Dog']);
        // A name that is no model stops the run.
        expect(errorOf(() => validateSplitTargets({ [TOKEN]: split(['create_bird', 'Bird']) }, spec))).toContain(
          'The request body of "POST /token" is the model Pet, and the IR holds no variant for a body that is one model.',
        );
      });

      it('keeps the strict rule for the same union written as a oneOf component', async () => {
        const spec = await parse(composed({ oneOf: pets, discriminator: { propertyName: 'kind', mapping } }), openapi);

        expect(targetsOf(spec, TOKEN)).toEqual(['Cat', 'Dog']);
        expect(errorOf(() => validateSplitTargets({ [TOKEN]: split(['create_cat', 'Cat']) }, spec))).toBe('no error');
        expect(errorOf(() => validateSplitTargets({ [TOKEN]: split(['create_base', 'Base']) }, spec))).toContain(
          'The request body of "POST /token" has the variants: Cat, Dog.',
        );
      });
    });

    describe('one rule for the model that a targetVariant names', () => {
      // `CodeGrant` is the marked variant. `Codegrant` is another model, which a response reads.
      const other = doc({
        exchangeResponse: ref('Codegrant'),
        schemas: { Codegrant: object({ serial: str }) },
      });
      const exchange = (target: string) => ({ [EXCHANGE]: split(['exchange_code', target]) });
      const kept = (spec: ApiSpec, target: string): string[] =>
        (toPublicClientSurface(spec, exchange(target)).operationHints?.[EXCHANGE].split ?? []).map(
          (s) => s.targetVariant,
        );

      it('reads a name that is another model as that model, in the check and in the narrow step', async () => {
        const spec = await parse(other, openapi);
        const surface = toPublicClientSurface(spec, undefined).spec;
        const refused =
          'ConfigError: operationHints: unknown targetVariant "Codegrant" for the split wrapper "exchange_code" of "POST /token/exchange". ' +
          'A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). ' +
          'The request body of "POST /token/exchange" has the variants: PasswordGrant, CodeGrant.';

        // `Codegrant` is the name of a model, so it names that model, and that
        // model is no variant of the body. Before, the check and the narrow
        // step read it as the variant `CodeGrant`, and the snippets read the
        // model `Codegrant`.
        expect(errorOf(() => validateSplitTargets(exchange('Codegrant'), spec))).toBe(refused);
        expect(errorOf(() => validateSplitTargets(exchange('Codegrant'), spec, surface))).toBe(refused);
        expect(kept(spec, 'Codegrant')).toEqual([]);
        // The name of the variant stays valid.
        expect(errorOf(() => validateSplitTargets(exchange('CodeGrant'), spec, surface))).toBe('no error');
        expect(kept(spec, 'CodeGrant')).toEqual(['CodeGrant']);
        // Two models differ from this name only in case: it names none.
        expect(errorOf(() => validateSplitTargets(exchange('CODEGRANT'), spec, surface))).toContain(
          'unknown targetVariant "CODEGRANT"',
        );
        expect(kept(spec, 'CODEGRANT')).toEqual([]);
      });

      it('reads the same name as the variant when no model has that name', async () => {
        const spec = await parse(doc(), openapi);
        const surface = toPublicClientSurface(spec, undefined).spec;

        expect(errorOf(() => validateSplitTargets(exchange('Codegrant'), spec))).toBe('no error');
        expect(errorOf(() => validateSplitTargets(exchange('Codegrant'), spec, surface))).toBe('no error');
        expect(kept(spec, 'Codegrant')).toEqual(['Codegrant']);
      });

      it('reads the name of a copy as that copy, when a model of the document differs from it only in case', async () => {
        // With `client_secret` omitted, the run makes the copy
        // `CodeGrantPublicClient`. `CodegrantPublicClient` is another model of
        // the document. The check reads the models of the two specs as one
        // list, so the name of the copy is the copy. Before, it read the
        // models of the document first, found the other model by its case,
        // and stopped a wrapper that the run keeps.
        const spec = await parse(doc({ schemas: { CodegrantPublicClient: object({ serial: str }) } }), openapi);
        const surface = toPublicClientSurface(spec, undefined, SECRET_FIELDS).spec;
        const onMarked = (target: string) => ({ [TOKEN]: split(['create_copy', target]) });
        const check = (hints: Record<string, OperationHint>) =>
          errorOf(() => validateSplitTargets(hints, spec, surface));

        expect(surface.models.map((m) => m.name)).toContain('CodeGrantPublicClient');
        expect(check(onMarked('CodeGrantPublicClient'))).toBe('no error');
        // The narrow step keeps that wrapper on the copy too.
        const kept = toPublicClientSurface(spec, onMarked('CodeGrantPublicClient'), SECRET_FIELDS);
        expect(kept.operationHints?.[TOKEN].split?.map((s) => s.targetVariant)).toEqual(['CodeGrantPublicClient']);
        // The model of the document is no variant of the body.
        expect(check(onMarked('CodegrantPublicClient'))).toContain(
          'unknown targetVariant "CodegrantPublicClient" for the split wrapper "create_copy" of "POST /token".',
        );
        // Two models differ from this name only in case: it names none.
        expect(check(onMarked('CODEGRANTPUBLICCLIENT'))).toContain('unknown targetVariant "CODEGRANTPUBLICCLIENT"');
        // On the narrowed operation, the name of the copy stops with its own message.
        expect(check({ [EXCHANGE]: split(['exchange_copy', 'CodeGrantPublicClient']) })).toContain(
          'names "CodeGrantPublicClient", a variant of the request body in this run only.',
        );
      });

      it('gives the check, the narrow step and the snippets one model for each name', async () => {
        for (const build of [other, doc()]) {
          const spec = await parse(build, openapi);
          const models = spec.models.map((m) => m.name);
          const variants = targetsOf(spec, EXCHANGE);
          const marked = spec.models.filter((m) => m.extensions?.['x-public-client'] === true).map((m) => m.name);
          for (const target of [...models, ...models.map((m) => m.toUpperCase()), 'Codegrant', 'codegrant', 'Nope']) {
            // The rule of the snippets: `matchSplitTarget` against each model that the emitter gets.
            const model = matchSplitTarget(target, models);
            const passes = errorOf(() => validateSplitTargets(exchange(target), spec)) === 'no error';

            // The check passes the name when that model is a variant of the body.
            expect(`${target}: ${passes}`).toBe(`${target}: ${model !== undefined && variants.includes(model)}`);
            // The narrow step keeps the wrapper when that model is a marked variant.
            expect(`${target}: ${kept(spec, target).length}`).toBe(
              `${target}: ${model !== undefined && marked.includes(model) && variants.includes(model) ? 1 : 0}`,
            );
          }
        }
      });
    });

    it('passes a wrapper that names a variant of a variant, and one that names the inner union', async () => {
      const spec = await parse(
        doc({
          schemas: {
            Grant: { oneOf: [ref('PasswordGrant'), ref('SocialGrant')] },
            SocialGrant: { oneOf: [ref('GithubGrant'), ref('CodeGrant')], ...PUBLIC },
            GithubGrant: grant('github'),
          },
        }),
        openapi,
      );
      const check = (target: string) =>
        errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', target]) }, spec));

      expect(check('SocialGrant')).toBe('no error');
      expect(check('GithubGrant')).toBe('no error');
      expect(check('CodeGrant')).toBe('no error');
      expect(check('Grant')).toContain('has the variants: PasswordGrant, SocialGrant, GithubGrant, CodeGrant.');
    });

    it('does not read a hint with no wrapper, or a hint for an operation that the spec does not have', () => {
      const hints: Record<string, OperationHint> = {
        [TOKEN]: { name: 'create', split: [] },
        [EXCHANGE]: { name: 'exchange' },
        // No step reads a hint whose key names no operation. `resolveOperations` writes the method in capitals.
        'POST /no/such/operation': split(['wrapped', 'Nope']),
        'post /token': split(['wrapped', 'Nope']),
      };

      expect(errorOf(() => validateSplitTargets(hints, full))).toBe('no error');
      expect(errorOf(() => validateSplitTargets({}, full))).toBe('no error');
    });

    describe('with the spec that the emitter gets', () => {
      const SECRET = { omitFields: ['client_secret'] };

      it('passes a wrapper of an operation with the mark that names a variant of the body in the surface: a copy', () => {
        const surface = toPublicClientSurface(full, undefined, SECRET).spec;
        const hints = {
          [TOKEN]: split(
            ['create_code', 'CodeGrant'],
            ['create_code_copy', 'CodeGrantPublicClient'],
            ['create_password_copy', 'PasswordGrantPublicClient'],
            ['create_code_copy_in_capitals', 'CODEGRANTPUBLICCLIENT'],
          ),
        };

        expect(errorOf(() => validateSplitTargets(hints, full, surface))).toBe('no error');
        // A full run makes no copy.
        expect(errorOf(() => validateSplitTargets(hints, full))).toContain(
          'unknown targetVariant "CodeGrantPublicClient" for the split wrapper "create_code_copy" of "POST /token".',
        );
      });

      it('names the variants of the document and the variants that the run adds', () => {
        const surface = toPublicClientSurface(full, undefined, SECRET).spec;

        expect(
          errorOf(() => validateSplitTargets({ [TOKEN]: split(['wrapped', 'Nope']) }, full, surface)),
        ).toMatchInlineSnapshot(
          `"ConfigError: operationHints: unknown targetVariant "Nope" for the split wrapper "wrapped" of "POST /token". A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). The request body of "POST /token" has the variants: PasswordGrant, CodeGrant. In this run it also has: PasswordGrantPublicClient, CodeGrantPublicClient."`,
        );
        // The run keeps `POST /token/exchange` through `CodeGrant`: only a name of the document is valid there.
        expect(
          errorOf(() => validateSplitTargets({ [EXCHANGE]: split(['wrapped', 'Nope']) }, full, surface)),
        ).toMatchInlineSnapshot(
          `"ConfigError: operationHints: unknown targetVariant "Nope" for the split wrapper "wrapped" of "POST /token/exchange". A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). The request body of "POST /token/exchange" has the variants: PasswordGrant, CodeGrant."`,
        );
      });

      describe('a name in another case, and the name of a copy, in a run that narrows the spec', () => {
        const check = (surface: ApiSpec, target: string): string =>
          errorOf(() => validateSplitTargets({ [EXCHANGE]: split(['exchange', target]) }, full, surface));
        /** One wrapper with each kind of field that the narrow step strips, and what the run makes of it. */
        const wrap = (key: string, targetVariant: string): Record<string, OperationHint> => ({
          [key]: {
            defaults: { client_secret: 'none', audience: 'api' },
            inferFromClient: ['client_secret', 'client_id'],
            split: [
              {
                name: 'wrapped',
                targetVariant,
                defaults: { client_secret: 'none' },
                inferFromClient: ['client_secret'],
                exposedParams: ['code', 'client_secret'],
                optionalParams: ['client_secret'],
              },
            ],
          },
        });
        const targetsOfSurface = (key: string, target: string, options?: { omitFields: string[] }): string[] =>
          (toPublicClientSurface(full, wrap(key, target), options).operationHints?.[key].split ?? []).map(
            (s) => s.targetVariant,
          );

        it('passes, on a narrowed operation, the name that the document gives a variant, with the mark or without it', () => {
          for (const options of [undefined, SECRET]) {
            const surface = toPublicClientSurface(full, undefined, options).spec;

            // The narrow step keeps the first wrapper, and drops the second with no message.
            expect(check(surface, 'CodeGrant')).toBe('no error');
            expect(check(surface, 'PasswordGrant')).toBe('no error');
          }
        });

        it('stops, on a narrowed operation, on the name of the copy of a marked variant: the narrow step cannot keep that wrapper', () => {
          const surface = toPublicClientSurface(full, undefined, SECRET).spec;

          expect(check(surface, 'CodeGrantPublicClient')).toMatchInlineSnapshot(
            `"ConfigError: operationHints: the split wrapper "exchange" of "POST /token/exchange" names "CodeGrantPublicClient", a variant of the request body in this run only. This run keeps "POST /token/exchange" through its variants, and it keeps a wrapper by the name that the document gives a marked variant: CodeGrant."`,
          );
          expect(check(surface, 'codegrantpublicclient')).toContain(
            'names "codegrantpublicclient", a variant of the request body in this run only.',
          );
          // The narrow step drops that wrapper, so the check must stop it.
          expect(targetsOfSurface(EXCHANGE, 'CodeGrantPublicClient', SECRET)).toEqual([]);
        });

        it('gives one answer for a marked variant in another case: a full run, an operation with the mark, a narrowed operation', () => {
          for (const options of [undefined, SECRET]) {
            const surface = toPublicClientSurface(full, undefined, options).spec;
            for (const key of [TOKEN, EXCHANGE]) {
              const hints = { [key]: split(['wrapped', 'CODEGrant']) };

              // The check passes the name in each run.
              expect(errorOf(() => validateSplitTargets(hints, full))).toBe('no error');
              expect(errorOf(() => validateSplitTargets(hints, full, surface))).toBe('no error');
            }
          }
          // The wrapper stays in each run. It keeps the name as written where
          // its variant keeps its name, as in a full run.
          expect(targetsOfSurface(TOKEN, 'CODEGrant')).toEqual(['CODEGrant']);
          expect(targetsOfSurface(EXCHANGE, 'CODEGrant')).toEqual(['CODEGrant']);
          // With an omitted field, each body sends the copy of the variant,
          // and the run points the wrapper at that copy.
          expect(targetsOfSurface(TOKEN, 'CODEGrant', SECRET)).toEqual(['CodeGrantPublicClient']);
          expect(targetsOfSurface(EXCHANGE, 'CODEGrant', SECRET)).toEqual(['CodeGrantPublicClient']);
        });

        it('passes, on a narrowed operation, a variant without the mark in another case: the narrow step drops it as it drops the name itself', () => {
          for (const options of [undefined, SECRET]) {
            const surface = toPublicClientSurface(full, undefined, options).spec;

            expect(check(surface, 'PASSWORDGrant')).toBe('no error');
            expect(targetsOfSurface(EXCHANGE, 'PASSWORDGrant', options)).toEqual([]);
            expect(targetsOfSurface(EXCHANGE, 'PasswordGrant', options)).toEqual([]);
          }
          // The operation with the mark keeps each variant, in each case of the name.
          expect(targetsOfSurface(TOKEN, 'PASSWORDGrant')).toEqual(['PASSWORDGrant']);
          expect(targetsOfSurface(TOKEN, 'PASSWORDGrant', SECRET)).toEqual(['PasswordGrantPublicClient']);
        });

        it('gives, for a name in another case, the surface of the name of the document', () => {
          // Each name is a variant of the body of its operation. The surface drops `POST /admin/token`.
          const rows = [
            [TOKEN, 'CODEGrant', 'CodeGrant'],
            [TOKEN, 'codegrant', 'CodeGrant'],
            [TOKEN, 'PASSWORDGrant', 'PasswordGrant'],
            [EXCHANGE, 'CODEGrant', 'CodeGrant'],
            [EXCHANGE, 'codegrant', 'CodeGrant'],
            [EXCHANGE, 'PASSWORDGrant', 'PasswordGrant'],
            [ADMIN, 'PASSWORDGrant', 'PasswordGrant'],
            [ADMIN, 'owner', 'Owner'],
          ];
          for (const options of [undefined, SECRET]) {
            for (const [key, written, name] of rows) {
              const exact = toPublicClientSurface(full, wrap(key, name), options);
              const inCase = toPublicClientSurface(full, wrap(key, written), options);
              // The wrapper keeps the name as written where the run does not give it the name of a copy.
              const expected = structuredClone(exact.operationHints!);
              for (const s of expected[key].split ?? []) if (s.targetVariant === name) s.targetVariant = written;

              expect(inCase.spec).toEqual(exact.spec);
              expect(inCase.operationHints).toEqual(expected);
            }
          }
        });

        it('gives a surface that a second run does not change, for a name in another case', () => {
          for (const options of [undefined, SECRET]) {
            for (const key of [TOKEN, EXCHANGE]) {
              const first = toPublicClientSurface(full, wrap(key, 'CODEGrant'), options);
              const second = toPublicClientSurface(first.spec, first.operationHints, options);

              expect(first.operationHints?.[key].split).toHaveLength(1);
              expect(second).toEqual(first);
              // The hints of the surface pass the check on that surface.
              expect(errorOf(() => validateSplitTargets(first.operationHints!, first.spec, second.spec))).toBe(
                'no error',
              );
            }
          }
        });

        it('keeps a wrapper of a narrowed operation, in the narrow step, exactly when the check reads its name as a marked variant', () => {
          const targets = ['CodeGrant', 'PasswordGrant', 'CODEGrant', 'PASSWORDGrant', 'CodeGrantPublicClient'];
          for (const options of [undefined, SECRET]) {
            const kept = targets.filter((target) => targetsOfSurface(EXCHANGE, target, options).length > 0);
            const surface = toPublicClientSurface(full, undefined, options).spec;
            const stopped = targets.filter((target) => check(surface, target) !== 'no error');

            // The run keeps the two wrappers that name the marked variant, and
            // drops the two that name the variant without the mark. The check
            // stops on the name of a copy: the run makes it with an omitted
            // field only, and cannot keep a wrapper with that name.
            expect(kept).toEqual(['CodeGrant', 'CODEGrant']);
            expect(stopped).toEqual(['CodeGrantPublicClient']);
          }
        });

        it('does not read a name that two variants differ from only in case', async () => {
          const twoCases = await parse(
            doc({
              schemas: {
                Grant: { oneOf: [ref('PasswordGrant'), ref('CodeGrant'), ref('Codegrant')] },
                Codegrant: grant('code2', PUBLIC),
              },
            }),
            openapi,
          );
          const kept = (target: string): number =>
            (
              toPublicClientSurface(twoCases, { [EXCHANGE]: split(['exchange', target]) }).operationHints?.[EXCHANGE]
                .split ?? []
            ).length;

          // The narrow step does not guess, as the check does not.
          expect(kept('CodeGrant')).toBe(1);
          expect(kept('Codegrant')).toBe(1);
          expect(kept('codegrant')).toBe(0);
          expect(
            errorOf(() =>
              validateSplitTargets(
                { [EXCHANGE]: split(['exchange', 'codegrant']) },
                twoCases,
                toPublicClientSurface(twoCases, undefined).spec,
              ),
            ),
          ).toContain('unknown targetVariant "codegrant"');
        });
      });

      it.each<[string, string, string]>([
        // The narrowed body has no copy of the variant without the mark.
        ['a copy that is a variant of another operation', EXCHANGE, 'PasswordGrantPublicClient'],
        ['the copy of the union component', TOKEN, 'GrantPublicClientAllVariants'],
        ['the narrowed copy of the union component', EXCHANGE, 'GrantPublicClient'],
        ['a name with the form of a copy name that the run does not make', TOKEN, 'TokenPublicClient'],
        ['the copy of a variant, on an operation that the surface drops', ADMIN, 'PasswordGrantPublicClient'],
      ])('stops on %s', (_name, key, target) => {
        const surface = toPublicClientSurface(full, undefined, SECRET).spec;

        expect(errorOf(() => validateSplitTargets({ [key]: split(['wrapped', target]) }, full, surface))).toContain(
          `unknown targetVariant "${target}" for the split wrapper "wrapped" of "${key}".`,
        );
      });

      it('reads the variants of the full spec for an operation that the surface narrows or drops', () => {
        const surface = toPublicClientSurface(full, undefined).spec;
        const hints = {
          // `PasswordGrant` carries no mark: the narrow step drops this wrapper with no message.
          [EXCHANGE]: split(['exchange_password', 'PasswordGrant']),
          // The surface has no `POST /admin/token`.
          [ADMIN]: split(['admin_password', 'PasswordGrant'], ['admin_owner', 'Owner']),
        };

        expect(errorOf(() => validateSplitTargets(hints, full, surface))).toBe('no error');
        expect(
          errorOf(() => validateSplitTargets({ [ADMIN]: split(['wrapped', 'CodeGrant']) }, full, surface)),
        ).toContain('The request body of "POST /admin/token" has the variants: PasswordGrant, Owner.');
      });

      it('passes the hints of a surface on that surface: a second run changes nothing', () => {
        const config = {
          [TOKEN]: split(['create_password', 'PasswordGrant'], ['create_code', 'CodeGrant']),
          [EXCHANGE]: split(['exchange_password', 'PasswordGrant'], ['exchange_code', 'CodeGrant']),
        };
        const first = toPublicClientSurface(full, config, SECRET);
        const second = toPublicClientSurface(first.spec, first.operationHints, SECRET);

        expect(second).toEqual(first);
        expect(errorOf(() => validateSplitTargets(first.operationHints!, first.spec, second.spec))).toBe('no error');
      });
    });
  });
});
