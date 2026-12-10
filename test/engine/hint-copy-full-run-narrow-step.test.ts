import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';

// The real narrow step, with a count of its calls.
vi.mock('../../src/ir/public-client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/ir/public-client.js')>();
  return { ...original, toPublicClientSurface: vi.fn(original.toPublicClientSurface) };
});

import { resolveCommand } from '../../src/cli/resolve.js';
import { prepareGeneration } from '../../src/engine/prepare-generation.js';
import type { FieldHints, FieldHintTargets } from '../../src/ir/field-hints.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { ApiSpec } from '../../src/ir/types.js';
import { parseSpec } from '../../src/parser/parse.js';

// Follow-up of #823. A full run asks for the spec of the public-client run of
// the same config (`publicClientSpecOf`) to tell the name of a copy from a
// name that no run has. That question runs the narrow step
// (`toPublicClientSurface`). These tests count the calls of the narrow step:
// a full run whose hints each name a model of the document does not call it,
// and a full run with such a name calls it one time for all its checks.

const SECRET = ['client_secret'];
const TOKEN = 'POST /token';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const ok = (schema: unknown) => ({ '200': { description: 'ok', ...json(schema) } });
const str = { type: 'string' };
const grant = (value: string, more: Record<string, unknown> = {}) => ({
  type: 'object',
  required: ['client_secret', 'grant_type'],
  properties: { client_secret: str, grant_type: { type: 'string', enum: [value] } },
  ...more,
});

/** The document of #808, with one more public service. */
const grantDoc = (openapi: string) => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    '/token': {
      post: {
        operationId: 'createToken',
        tags: ['Tokens'],
        'x-public-client': true,
        requestBody: json(ref('Grant')),
        responses: ok(ref('Token')),
      },
    },
    '/token/exchange': {
      post: {
        operationId: 'exchangeToken',
        tags: ['Tokens'],
        requestBody: json(ref('Grant')),
        responses: ok(ref('Grant')),
      },
    },
    '/sessions': {
      get: {
        operationId: 'listSessions',
        tags: ['Sessions'],
        'x-public-client': true,
        responses: ok({ type: 'array', items: ref('Session') }),
      },
    },
  },
  components: {
    schemas: {
      CodeGrant: grant('code', { 'x-public-client': true }),
      PasswordGrant: grant('password'),
      Grant: { oneOf: [ref('PasswordGrant'), ref('CodeGrant')] },
      Token: { type: 'object', properties: { access_token: str } },
      Session: { type: 'object', properties: { id: str } },
    },
  },
});

interface Config {
  modelHints?: Record<string, string>;
  fieldHints?: FieldHints;
  operationHints?: Record<string, OperationHint>;
}

const errorText = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const split = (targetVariant: string): Record<string, OperationHint> => ({
  [TOKEN]: { split: [{ name: 'wrapped', targetVariant }] },
});

/** Hints that each name a model, a field or a variant of the document. */
const OF_THE_DOCUMENT: Config = {
  modelHints: { Grant: 'Sessions', Token: 'Sessions' },
  fieldHints: { CodeGrant: { grant_type: 'grantType' } },
  operationHints: split('CodeGrant'),
};
/** The same, with a key for a copy in `modelHints` and in `fieldHints`. */
const WITH_COPIES: Config = {
  modelHints: { ...OF_THE_DOCUMENT.modelHints, GrantPublicClient: 'Sessions', CodeGrantPublicClient: 'Sessions' },
  fieldHints: { ...OF_THE_DOCUMENT.fieldHints, CodeGrantPublicClient: { grant_type: 'kind' } },
  operationHints: OF_THE_DOCUMENT.operationHints,
};

// The OpenAPI version changes no result of these tests. They run for one version.
describe.each(['3.1.0'])(
  'the narrow step in a full run with a hint for a public-client copy (follow-up of #823), OpenAPI %s',
  (openapi) => {
    let tmp: string;
    let file: string;
    const narrow = vi.mocked(toPublicClientSurface);

    beforeAll(() => {
      tmp = mkdtempSync(join(os.tmpdir(), 'oagen-hint-copy-narrow-step-'));
      file = join(tmp, 'spec.json');
      writeFileSync(file, JSON.stringify(grantDoc(openapi)));
    });

    afterAll(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    beforeEach(() => {
      narrow.mockClear();
    });

    const parse = async (config: Config): Promise<{ spec: ApiSpec; fieldHintTargets?: FieldHintTargets }> => {
      let fieldHintTargets: FieldHintTargets | undefined;
      const spec = await parseSpec(file, {
        fieldHints: config.fieldHints,
        operationHints: config.operationHints,
        onFieldHintTargets: (targets) => (fieldHintTargets = targets),
      });
      return { spec, fieldHintTargets };
    };
    /** The outcome of the real `prepareGeneration`, and the number of calls of the narrow step. */
    const prepare = async (config: Config, publicClient: boolean): Promise<{ outcome: string; calls: number }> => {
      const { spec, fieldHintTargets } = await parse(config);
      narrow.mockClear();
      const outcome = await prepareGeneration(spec, {
        outputDir: join(tmp, 'sdk'),
        publicClient,
        publicClientOmitFields: SECRET,
        ...config,
        fieldHintTargets,
      }).then(() => 'no error', errorText);
      return { outcome, calls: narrow.mock.calls.length };
    };

    it('a full run does not narrow when each hint names a model of the document', async () => {
      expect(await prepare({}, false)).toEqual({ outcome: 'no error', calls: 0 });
      expect(await prepare(OF_THE_DOCUMENT, false)).toEqual({ outcome: 'no error', calls: 0 });
    });

    it('a full run narrows one time for the keys of the copies of the two hints', async () => {
      expect(await prepare(WITH_COPIES, false)).toEqual({ outcome: 'no error', calls: 1 });
      // One hint with such a key is one call too.
      expect(await prepare({ modelHints: WITH_COPIES.modelHints }, false)).toEqual({ outcome: 'no error', calls: 1 });
      expect(await prepare({ fieldHints: WITH_COPIES.fieldHints }, false)).toEqual({ outcome: 'no error', calls: 1 });
    });

    it('a full run narrows one time when each of the three checks finds a name that the document does not have', async () => {
      const config = { ...WITH_COPIES, operationHints: split('CodeGrantPublicClient') };

      expect(await prepare(config, false)).toEqual({
        outcome:
          'ConfigError: operationHints: the split wrapper "wrapped" of "POST /token" names "CodeGrantPublicClient", a model that only a --public-client run has. ' +
          'A run without --public-client writes the wrapper too. The request body of "POST /token" has the variants: PasswordGrant, CodeGrant.',
        calls: 1,
      });
      // The public-client run of the same config passes, with its one narrow step.
      expect(await prepare(config, true)).toEqual({ outcome: 'no error', calls: 1 });
    });

    it('a full run narrows one time for a name that no run has, and stops', async () => {
      expect(await prepare({ modelHints: { Nope: 'Tokens' } }, false)).toEqual({
        outcome:
          'ConfigError: modelHints: unknown model "Nope". Hint keys must match an IR model name (post-cleanSchemaName/schemaNameTransform).',
        calls: 1,
      });
      expect(await prepare({ operationHints: split('Nope') }, false)).toEqual({
        outcome:
          'ConfigError: operationHints: unknown targetVariant "Nope" for the split wrapper "wrapped" of "POST /token". ' +
          'A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). ' +
          'The request body of "POST /token" has the variants: PasswordGrant, CodeGrant.',
        calls: 1,
      });
    });

    it('a public-client run narrows one time, as before', async () => {
      expect(await prepare({}, true)).toEqual({ outcome: 'no error', calls: 1 });
      expect(await prepare(OF_THE_DOCUMENT, true)).toEqual({ outcome: 'no error', calls: 1 });
      expect(await prepare(WITH_COPIES, true)).toEqual({ outcome: 'no error', calls: 1 });
      expect(await prepare({ modelHints: { Nope: 'Tokens' } }, true)).toMatchObject({ calls: 1 });
    });

    it('resolve narrows in a full run only for a split target that the document does not have', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const resolve = async (config: Config, publicClient: boolean) => {
          narrow.mockClear();
          const outcome = await resolveCommand({
            spec: file,
            publicClient,
            publicClientOmitFields: SECRET,
            operationHints: config.operationHints,
            fieldHints: config.fieldHints,
          }).then(() => 'no error', errorText);
          return { outcome, calls: narrow.mock.calls.length };
        };

        expect(await resolve(WITH_COPIES, false)).toEqual({ outcome: 'no error', calls: 0 });
        expect(await resolve(WITH_COPIES, true)).toEqual({ outcome: 'no error', calls: 1 });
        // `resolve` gives the message that `generate` gives.
        const full = await resolve({ operationHints: split('CodeGrantPublicClient') }, false);
        expect(full).toEqual(await prepare({ operationHints: split('CodeGrantPublicClient') }, false));
        expect(full.calls).toBe(1);
        expect(full.outcome).toContain('a model that only a --public-client run has');
      } finally {
        log.mockRestore();
      }
    });
  },
);
