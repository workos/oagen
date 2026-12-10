import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from '../../src/errors.js';
import { defaultSdkBehavior, mergeSdkBehavior, type DeepPartial, type SdkBehavior } from '../../src/ir/sdk-behavior.js';
import { parseSpec, type ParseOptions } from '../../src/parser/parse.js';

// Follow-up of #817. The parser always set `ApiSpec.sdk` to
// `defaultSdkBehavior()`. The option `sdkBehavior` now gives the overrides:
// the parser merges them over the defaults.

// The OpenAPI version changes no result of these tests. They run for one version.
const VERSIONS = ['3.1.0'];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A document with one operation and one component model, written to a file. */
function writeDocument(openapi: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-sdk-behavior-option-'));
  dirs.push(dir);
  const file = join(dir, 'spec.json');
  const pet = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
  writeFileSync(
    file,
    JSON.stringify({
      openapi,
      info: { title: 'Pets', version: '1' },
      paths: {
        '/pets': {
          get: {
            operationId: 'listPets',
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } } },
                },
              },
            },
          },
        },
      },
      components: { schemas: { Pet: pet } },
    }),
  );
  return file;
}

/** The overrides of the example of README.md. */
const OVERRIDES: DeepPartial<SdkBehavior> = {
  retry: { backoff: { initialDelay: 0.5, maxDelay: 8.0 } },
  timeout: { defaultTimeoutSeconds: 30, timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' },
  pagination: { autoPageDelayMs: 0 },
};

describe.each(VERSIONS)('follow-up of #817: ParseOptions.sdkBehavior (OAS %s)', (openapi) => {
  it('without the option, ApiSpec.sdk is the defaults', async () => {
    const spec = await parseSpec(writeDocument(openapi));
    expect(spec.sdk).toEqual(defaultSdkBehavior());
    expect((await parseSpec(writeDocument(openapi), {})).sdk).toEqual(defaultSdkBehavior());
    expect((await parseSpec(writeDocument(openapi), { sdkBehavior: undefined })).sdk).toEqual(defaultSdkBehavior());
  });

  it('with the option, ApiSpec.sdk is the overrides merged over the defaults', async () => {
    const spec = await parseSpec(writeDocument(openapi), { sdkBehavior: OVERRIDES });
    expect(spec.sdk).toEqual(mergeSdkBehavior(OVERRIDES));
    // The keys of the override, and the keys beside them that keep their default.
    expect(spec.sdk.retry.backoff).toEqual({ initialDelay: 0.5, multiplier: 2, maxDelay: 8, jitterFactor: 0.5 });
    expect(spec.sdk.retry.maxRetries).toBe(3);
    expect(spec.sdk.timeout).toEqual({ defaultTimeoutSeconds: 30, timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' });
    expect(spec.sdk.telemetry).toEqual(defaultSdkBehavior().telemetry);
  });

  it('an array replaces the default, and a new status code joins the map', async () => {
    const spec = await parseSpec(writeDocument(openapi), {
      sdkBehavior: { retry: { retryableStatusCodes: [429] }, errors: { statusCodeMap: { 418: 'Teapot' } } },
    });
    expect(spec.sdk.retry.retryableStatusCodes).toEqual([429]);
    expect(spec.sdk.errors.statusCodeMap).toEqual({ ...defaultSdkBehavior().errors.statusCodeMap, 418: 'Teapot' });
  });

  it('the option changes ApiSpec.sdk and no other key of the IR', async () => {
    const file = writeDocument(openapi);
    const { sdk: _plainSdk, ...plain } = await parseSpec(file);
    const { sdk: _overriddenSdk, ...overridden } = await parseSpec(file, { sdkBehavior: OVERRIDES });
    expect(overridden).toEqual(plain);
  });

  it('an empty override gives the defaults', async () => {
    expect((await parseSpec(writeDocument(openapi), { sdkBehavior: {} })).sdk).toEqual(defaultSdkBehavior());
  });

  it('a full policy is an override: the policy of one parse gives the same policy to the next parse', async () => {
    const file = writeDocument(openapi);
    const first = await parseSpec(file, { sdkBehavior: OVERRIDES });
    const second = await parseSpec(file, { sdkBehavior: first.sdk });
    expect(second.sdk).toEqual(first.sdk);
    // A config can also give the result of `mergeSdkBehavior()`.
    const merged = await parseSpec(file, { sdkBehavior: mergeSdkBehavior(OVERRIDES) });
    expect(merged.sdk).toEqual(first.sdk);
  });

  it('two parses with one option do not share the policy objects of the defaults', async () => {
    const options: ParseOptions = { sdkBehavior: { timeout: { defaultTimeoutSeconds: 30 } } };
    const first = await parseSpec(writeDocument(openapi), options);
    const second = await parseSpec(writeDocument(openapi), options);
    first.sdk.retry.maxRetries = 99;
    first.sdk.timeout.defaultTimeoutSeconds = 1;
    expect(second.sdk.retry.maxRetries).toBe(3);
    expect(second.sdk.timeout.defaultTimeoutSeconds).toBe(30);
    expect(options.sdkBehavior).toEqual({ timeout: { defaultTimeoutSeconds: 30 } });
  });

  describe('an override that is not valid stops the parse', () => {
    it.each([
      ['a policy as a number', { timeout: 30 }, ['sdkBehavior.timeout must be an object, not a number']],
      ['a policy as null', { retry: null }, ['sdkBehavior.retry must be an object, not null']],
      [
        'a number as a string',
        { retry: { maxRetries: '5' } },
        ['sdkBehavior.retry.maxRetries must be a number, not a string'],
      ],
      [
        'an array as a number, and a boolean as a string',
        { retry: { retryableStatusCodes: 429 }, telemetry: { enabledByDefault: 'no' } },
        [
          'sdkBehavior.retry.retryableStatusCodes must be an array, not a number',
          'sdkBehavior.telemetry.enabledByDefault must be a boolean, not a string',
        ],
      ],
      [
        'a key that no policy has',
        { retries: { maxRetries: 5 } },
        [
          'sdkBehavior.retries is not a key of sdkBehavior (retry, errors, telemetry, pagination, idempotency, logging, userAgent, requestGuard, timeout)',
        ],
      ],
      [
        'a key that the policy does not have, beside a valid key',
        { timeout: { defaultTimeoutSeconds: 30, seconds: 30 } },
        ['sdkBehavior.timeout.seconds is not a key of sdkBehavior.timeout (defaultTimeoutSeconds, timeoutEnvVar)'],
      ],
      ['the overrides as null', null, ['sdkBehavior must be an object, not null']],
      ['the overrides as an array', [], ['sdkBehavior must be an object, not an array']],
      ['the overrides as a string', 'default', ['sdkBehavior must be an object, not a string']],
    ])('%s', async (_name, sdkBehavior, faults) => {
      const parse = parseSpec(writeDocument(openapi), { sdkBehavior } as ParseOptions);
      await expect(parse).rejects.toBeInstanceOf(ConfigError);
      await expect(parse).rejects.toThrow(
        `sdkBehavior: the overrides are not valid:\n${faults.map((fault) => `  ${fault}`).join('\n')}\n` +
          'Hint: Use the keys and the types that `SdkBehavior` declares. `defaultSdkBehavior()` returns the defaults.',
      );
    });
  });

  it('the optional keys and a new status code are valid, and go to ApiSpec.sdk', async () => {
    const spec = await parseSpec(writeDocument(openapi), {
      sdkBehavior: {
        errors: { errorDocUrlTemplate: 'https://example.com/errors/{code}', statusCodeMap: { 418: 'Teapot' } },
        timeout: { timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' },
      },
    });
    expect(spec.sdk.errors.errorDocUrlTemplate).toBe('https://example.com/errors/{code}');
    expect(spec.sdk.errors.statusCodeMap[418]).toBe('Teapot');
    expect(spec.sdk.timeout).toEqual({ defaultTimeoutSeconds: 60, timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' });
  });
});
