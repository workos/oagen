import { describe, expect, it } from 'vitest';
import {
  defaultSdkBehavior,
  mergeSdkBehavior,
  sdkBehaviorOverrideFaults,
  type DeepPartial,
  type SdkBehavior,
} from '../../src/ir/sdk-behavior.js';

// Follow-up of #817. The parser merges the `sdkBehavior` key of
// `oagen.config.ts` over the defaults. No compiler checks a config that the
// CLI loads, so the parser asks `sdkBehaviorOverrideFaults` first. These
// tests pin what the check refuses, and that it refuses no value that the
// type `DeepPartial<SdkBehavior>` accepts.

type Path = string[];

/** `T` with each key required, at each depth. An array is one value. */
type DeepRequired<T> = {
  [K in keyof T]-?: T[K] extends unknown[] ? T[K] : T[K] extends object ? DeepRequired<T[K]> : T[K];
};

/** The path of each value of `value`: each object, each array and each single value. An array is one value. */
function pathsOf(value: unknown, path: Path = []): Path[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [path];
  const below = Object.entries(value).flatMap(([key, entry]) => pathsOf(entry, [...path, key]));
  return path.length === 0 ? below : [path, ...below];
}

/** The value of `root` at `path`. */
const at = (root: unknown, path: Path): unknown =>
  path.reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], root);

/** An object that has `value` at `path` and no other key. */
const only = (path: Path, value: unknown): unknown =>
  path.reduceRight<unknown>((below, key) => ({ [key]: below }), value);

/** The name of a type as a fault gives it. */
const named = (value: unknown): string => {
  if (value === null) return 'null';
  const type = Array.isArray(value) ? 'array' : typeof value;
  return `${type === 'object' || type === 'array' ? 'an' : 'a'} ${type}`;
};

/** One value of each type that a config can hold. */
const SAMPLES: unknown[] = [null, {}, [], 'text', 7, true, () => 7];

const DEFAULTS = defaultSdkBehavior();
const PATHS = pathsOf(DEFAULTS);

describe('follow-up of #817: sdkBehaviorOverrideFaults', () => {
  it('reads each value of the defaults: 9 policies, and 42 values in all', () => {
    // The matrix below must not pass because it has no row.
    expect(Object.keys(DEFAULTS)).toHaveLength(9);
    expect(PATHS).toHaveLength(42);
    expect(PATHS.map((path) => path.join('.'))).toContain('retry.backoff.maxDelay');
    expect(PATHS.map((path) => path.join('.'))).toContain('errors.statusCodeMap.429');
  });

  describe('a value that the type accepts has no fault', () => {
    it('no override, and an empty override', () => {
      expect(sdkBehaviorOverrideFaults(undefined)).toEqual([]);
      expect(sdkBehaviorOverrideFaults({})).toEqual([]);
    });

    it('the defaults, and a merged policy', () => {
      // A config can give a full policy: `sdkBehavior: mergeSdkBehavior({ … })`.
      expect(sdkBehaviorOverrideFaults(DEFAULTS)).toEqual([]);
      expect(sdkBehaviorOverrideFaults(mergeSdkBehavior({ retry: { maxRetries: 5 } }))).toEqual([]);
    });

    it('each key of the type, the optional keys and a new status code included', () => {
      // The compiler refuses this value when it does not have each key of
      // `SdkBehavior`, the optional keys included. So a new optional key of a
      // policy must come here, and the check must know it (`OPTIONAL_KEYS`).
      const every: DeepRequired<SdkBehavior> = {
        retry: {
          retryableStatusCodes: [],
          maxRetries: 0,
          retryOnConnectionError: false,
          retryOnTimeout: false,
          backoff: { initialDelay: 0, multiplier: 1, maxDelay: 0, jitterFactor: 0 },
        },
        errors: {
          statusCodeMap: { 400: 'Invalid', 418: 'Teapot' },
          serverErrorKind: '',
          clientErrorKind: '',
          errorDocUrlTemplate: 'https://example.com/errors/{code}',
        },
        telemetry: { enabledByDefault: false, headerName: '', requestIdHeader: '' },
        pagination: { autoPageDelayMs: 350 },
        idempotency: { headerName: '', autoGenerateForPost: false },
        logging: { enabled: false, events: ['request.start'] },
        userAgent: {
          sdkIdentifierTemplate: '',
          includeRuntimeVersion: false,
          allowAppInfo: false,
          aiAgentEnvVars: [{ envVar: 'MY_AGENT', agentName: 'MyAgent' }],
        },
        requestGuard: { optionKeys: [] },
        timeout: { defaultTimeoutSeconds: 30, timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' },
      };
      expect(sdkBehaviorOverrideFaults(every)).toEqual([]);
    });

    it.each(PATHS.map((path) => [path.join('.'), path] as const))('%s alone, with its default', (_name, path) => {
      expect(sdkBehaviorOverrideFaults(only(path, at(DEFAULTS, path)))).toEqual([]);
    });

    it.each(PATHS.map((path) => [path.join('.'), path] as const))('%s set to undefined', (_name, path) => {
      // `undefined` is "no override", as it is for `mergeSdkBehavior()`.
      const override = only(path, undefined);
      expect(sdkBehaviorOverrideFaults(override)).toEqual([]);
      expect(mergeSdkBehavior(override as DeepPartial<SdkBehavior>)).toEqual(DEFAULTS);
    });
  });

  describe('a value that does not have the type of its default is one fault', () => {
    // Each value of the defaults, replaced by one value of each other type.
    const rows = PATHS.flatMap((path) =>
      SAMPLES.filter((sample) => named(sample) !== named(at(DEFAULTS, path))).map(
        (sample) => [path.join('.'), named(sample), path, sample] as const,
      ),
    );

    it('has 6 rows for each value of the defaults', () => {
      expect(rows).toHaveLength(PATHS.length * (SAMPLES.length - 1));
    });

    it.each(rows)('%s as %s', (name, given, path, sample) => {
      expect(sdkBehaviorOverrideFaults(only(path, sample))).toEqual([
        `sdkBehavior.${name} must be ${named(at(DEFAULTS, path))}, not ${given}`,
      ]);
    });

    it.each(SAMPLES.filter((sample) => named(sample) !== 'an object').map((sample) => [named(sample), sample]))(
      'the overrides as %s',
      (given, sample) => {
        expect(sdkBehaviorOverrideFaults(sample)).toEqual([`sdkBehavior must be an object, not ${given}`]);
      },
    );

    it('names the examples of the docs', () => {
      expect(sdkBehaviorOverrideFaults({ timeout: 30 })).toEqual([
        'sdkBehavior.timeout must be an object, not a number',
      ]);
      expect(sdkBehaviorOverrideFaults({ retry: null })).toEqual(['sdkBehavior.retry must be an object, not null']);
      expect(sdkBehaviorOverrideFaults({ retry: { maxRetries: '5' } })).toEqual([
        'sdkBehavior.retry.maxRetries must be a number, not a string',
      ]);
      expect(sdkBehaviorOverrideFaults({ retry: { retryableStatusCodes: 429 } })).toEqual([
        'sdkBehavior.retry.retryableStatusCodes must be an array, not a number',
      ]);
      expect(sdkBehaviorOverrideFaults({ errors: { statusCodeMap: { 404: null } } })).toEqual([
        'sdkBehavior.errors.statusCodeMap.404 must be a string, not null',
      ]);
    });

    it('gives one fault for each value, in the order of the keys of the override', () => {
      expect(
        sdkBehaviorOverrideFaults({
          timeout: 30,
          retry: { backoff: 'fast', maxRetries: '5', retryOnTimeout: true },
          pagination: { autoPageDelayMs: 0 },
          logging: [],
        }),
      ).toEqual([
        'sdkBehavior.timeout must be an object, not a number',
        'sdkBehavior.retry.backoff must be an object, not a string',
        'sdkBehavior.retry.maxRetries must be a number, not a string',
        'sdkBehavior.logging must be an object, not an array',
      ]);
    });

    it('does not read below a value of the wrong type', () => {
      // `retry` is one fault. The keys of the array are not keys of `retry`.
      expect(sdkBehaviorOverrideFaults({ retry: [{ maxRetries: '5' }] })).toEqual([
        'sdkBehavior.retry must be an object, not an array',
      ]);
    });
  });

  describe('a key that no policy has is one fault', () => {
    // The merge keeps such a key, and no emitter reads it: the override has
    // no effect, and no message says so.
    const POLICIES = 'retry, errors, telemetry, pagination, idempotency, logging, userAgent, requestGuard, timeout';
    const RETRY = 'retryableStatusCodes, maxRetries, retryOnConnectionError, retryOnTimeout, backoff';

    it.each([
      [
        'a key that is not a policy',
        { retries: { maxRetries: 5 } },
        `sdkBehavior.retries is not a key of sdkBehavior (${POLICIES})`,
      ],
      [
        'a policy with another case',
        { useragent: { allowAppInfo: false } },
        `sdkBehavior.useragent is not a key of sdkBehavior (${POLICIES})`,
      ],
      [
        'a key that the policy does not have',
        { retry: { maxRetry: 5 } },
        `sdkBehavior.retry.maxRetry is not a key of sdkBehavior.retry (${RETRY})`,
      ],
      [
        'a key of another policy',
        { retry: { defaultTimeoutSeconds: 30 } },
        `sdkBehavior.retry.defaultTimeoutSeconds is not a key of sdkBehavior.retry (${RETRY})`,
      ],
      [
        'a key below a policy',
        { retry: { backoff: { delay: 1 } } },
        'sdkBehavior.retry.backoff.delay is not a key of sdkBehavior.retry.backoff (initialDelay, multiplier, maxDelay, jitterFactor)',
      ],
      [
        'a key of the prototype of an object',
        { retry: { toString: 5 } },
        `sdkBehavior.retry.toString is not a key of sdkBehavior.retry (${RETRY})`,
      ],
      [
        'the optional key of another policy',
        { errors: { timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' } },
        'sdkBehavior.errors.timeoutEnvVar is not a key of sdkBehavior.errors (statusCodeMap, serverErrorKind, clientErrorKind, errorDocUrlTemplate)',
      ],
    ])('%s', (_name, override, fault) => {
      expect(sdkBehaviorOverrideFaults(override)).toEqual([fault]);
    });

    it.each([undefined, null, 5, {}])('is a fault for each value of the key: %s', (value) => {
      // The name of the key is the fault. The type refuses it for each value too.
      expect(sdkBehaviorOverrideFaults({ retries: value })).toEqual([
        `sdkBehavior.retries is not a key of sdkBehavior (${POLICIES})`,
      ]);
    });

    it('comes with the other faults, in the order of the keys of the override', () => {
      expect(sdkBehaviorOverrideFaults({ timeout: 30, retry: { maxRetries: '5', maxRetry: 5 } })).toEqual([
        'sdkBehavior.timeout must be an object, not a number',
        'sdkBehavior.retry.maxRetries must be a number, not a string',
        `sdkBehavior.retry.maxRetry is not a key of sdkBehavior.retry (${RETRY})`,
      ]);
    });
  });

  describe('a key that the defaults do not set', () => {
    it('an optional key takes a string, and no other type', () => {
      expect(sdkBehaviorOverrideFaults({ timeout: { timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' } })).toEqual([]);
      expect(sdkBehaviorOverrideFaults({ errors: { errorDocUrlTemplate: 'https://example.com/{code}' } })).toEqual([]);
      expect(sdkBehaviorOverrideFaults({ timeout: { timeoutEnvVar: 30 } })).toEqual([
        'sdkBehavior.timeout.timeoutEnvVar must be a string, not a number',
      ]);
      expect(sdkBehaviorOverrideFaults({ errors: { errorDocUrlTemplate: null } })).toEqual([
        'sdkBehavior.errors.errorDocUrlTemplate must be a string, not null',
      ]);
    });

    it('errors.statusCodeMap takes each status code, with a string', () => {
      expect(sdkBehaviorOverrideFaults({ errors: { statusCodeMap: { 418: 'Teapot', 503: 'Unavailable' } } })).toEqual(
        [],
      );
      expect(sdkBehaviorOverrideFaults({ errors: { statusCodeMap: { 418: 5, 404: 'Missing', 451: null } } })).toEqual([
        'sdkBehavior.errors.statusCodeMap.418 must be a string, not a number',
        'sdkBehavior.errors.statusCodeMap.451 must be a string, not null',
      ]);
    });
  });

  describe('what the check does not read', () => {
    // The type `DeepPartial<SdkBehavior>` checks the entries of an array in a
    // typed config. No type checks the value of a number.
    it.each([
      ['an entry of an array', { retry: { retryableStatusCodes: ['429'] } }],
      ['a key of an entry of an array', { userAgent: { aiAgentEnvVars: [{ env: 'MY_AGENT' }] } }],
      ['the value of a number', { retry: { maxRetries: -1 } }],
      ['the value of a string', { errors: { serverErrorKind: '' } }],
    ])('%s', (_name, override) => {
      expect(sdkBehaviorOverrideFaults(override)).toEqual([]);
    });

    it('the type refuses the entries, and each value that the check refuses', () => {
      // `npm run typecheck` reads these lines: a line that compiles is an error there.
      const refused: DeepPartial<SdkBehavior>[] = [
        // @ts-expect-error -- a status code is a number.
        { retry: { retryableStatusCodes: ['429'] } },
        // @ts-expect-error -- `env` is not a key of an entry.
        { userAgent: { aiAgentEnvVars: [{ env: 'MY_AGENT' }] } },
        // @ts-expect-error -- `retries` is not a policy.
        { retries: { maxRetries: 5 } },
        // @ts-expect-error -- `maxRetry` is not a key of the retry policy.
        { retry: { maxRetry: 5 } },
        // @ts-expect-error -- `timeoutEnvVar` is a string.
        { timeout: { timeoutEnvVar: 30 } },
        // @ts-expect-error -- an error kind is a string.
        { errors: { statusCodeMap: { 418: 5 } } },
        // @ts-expect-error -- `timeout` is a policy, not a number.
        { timeout: 30 },
        // @ts-expect-error -- a policy is not `null`.
        { retry: null },
        // @ts-expect-error -- `maxRetries` is a number.
        { retry: { maxRetries: '5' } },
      ];
      expect(refused).toHaveLength(9);
    });
  });

  it('does not change the override or the defaults', () => {
    const override = { timeout: 30, retry: { backoff: { maxDelay: 8 } } };
    const copy = structuredClone(override);
    sdkBehaviorOverrideFaults(override);
    expect(override).toEqual(copy);
    expect(defaultSdkBehavior()).toEqual(DEFAULTS);
  });
});
