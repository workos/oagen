import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultSdkBehavior, mergeSdkBehavior, type DeepPartial, type SdkBehavior } from '../../src/ir/sdk-behavior.js';

// Follow-up of #817. README.md shows a `sdkBehavior` key of `oagen.config.ts`.
// No code read the key: an emitter always got `defaultSdkBehavior()` in
// `ctx.spec.sdk`. Now `OagenConfig` has the key, and each command that parses
// a spec gives it to the parser. These tests run the real CLI.

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/cli/index.ts');
const VERSIONS = ['3.0.3', '3.1.0'];
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'];

function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(
      'node',
      ['--import', 'tsx', CLI, ...args],
      { env: { ...process.env, OPENAPI_SPEC_PATH: undefined, DOTENV_CONFIG_PATH: '/dev/null' } },
      (error, stdout, stderr) => {
        done({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr });
      },
    );
  });
}

/** The overrides of the example of README.md, and one array. */
const OVERRIDES: DeepPartial<SdkBehavior> = {
  retry: { retryableStatusCodes: [429], backoff: { initialDelay: 0.5, maxDelay: 8.0 } },
  timeout: { defaultTimeoutSeconds: 30, timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' },
  pagination: { autoPageDelayMs: 0 },
};
const MERGED = mergeSdkBehavior(OVERRIDES);
const DEFAULTS = defaultSdkBehavior();

const dir = resolve(os.tmpdir(), `oagen-sdk-behavior-config-${process.pid}`);
const file = (name: string): string => resolve(dir, name);
const specOf = (openapi: string): string => file(`spec-${openapi}.json`);

/**
 * `GET /pets` returns `Pet`. `POST /token` has the public-client mark, so a
 * public-client run keeps it.
 */
const documentOf = (openapi: string) => ({
  openapi,
  info: { title: 'Pets', version: '1' },
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        tags: ['Pets'],
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
          },
        },
      },
    },
    '/token': {
      post: {
        operationId: 'createToken',
        tags: ['Tokens'],
        'x-public-client': true,
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
          },
        },
      },
    },
  },
  components: {
    schemas: { Pet: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
  },
});

/**
 * The source of a config. Its emitter writes two files. `surface.json` is
 * the surface of the SDK, as the extractor of the config reads it, with the
 * policy that the emitter got: `ctx.spec.sdk`, and the `sdk` of the spec
 * argument. The path of the second file has three values of the policy, so
 * that a dry run shows them.
 */
const configSource = (keys: string): string => `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const surfaceOf = (spec, ctx) => ({
  language: 'policy',
  extractedFrom: 'sdk',
  extractedAt: '2026-01-01T00:00:00.000Z',
  classes: {},
  interfaces: Object.fromEntries(
    spec.models.map((m) => [
      m.name,
      {
        name: m.name,
        fields: Object.fromEntries(m.fields.map((f) => [f.name, { name: f.name, type: 'string', optional: !f.required }])),
        extends: [],
      },
    ]),
  ),
  typeAliases: {},
  enums: {},
  exports: {},
  operations: ctx.resolvedOperations.map((r) => r.operation.name),
  sdk: ctx.spec.sdk,
  sdkOfSpecArgument: spec.sdk,
});
const policyPath = ({ timeout, retry }) =>
  \`policy/timeout-\${timeout.defaultTimeoutSeconds}/initial-delay-\${retry.backoff.initialDelay}/multiplier-\${retry.backoff.multiplier}.txt\`;
export default {
  extractors: [{
    language: 'policy',
    hints: { derivedModelNames: () => [] },
    extract: async (sdkPath) => JSON.parse(readFileSync(join(sdkPath, 'surface.json'), 'utf8')),
  }],
  emitters: [{
    language: 'policy',
    generateModels: () => [],
    generateEnums: () => [],
    generateResources: () => [],
    generateClient: (spec, ctx) => [
      { path: 'surface.json', content: JSON.stringify(surfaceOf(spec, ctx), null, 2) + '\\n', headerPlacement: 'skip' },
      { path: policyPath(ctx.spec.sdk), content: '\\n', headerPlacement: 'skip' },
    ],
    generateErrors: () => [],
    generateTypeSignatures: () => [],
    generateTests: () => [],
    fileHeader: () => '',
  }],
  ${keys}
};
`;

const withKey = file('with-key.config.mjs');
const withoutKey = file('without-key.config.mjs');
const withDocUrl = file('with-doc-url.config.mjs');
const notValid = file('not-valid.config.mjs');
const runner = file('smoke-runner.mjs');
const irPolicy = file('smoke-ir-policy.json');

interface Recorded {
  interfaces: Record<string, unknown>;
  operations: string[];
  sdk: unknown;
  sdkOfSpecArgument: unknown;
}
const recordedIn = (sdk: string): Recorded =>
  JSON.parse(readFileSync(resolve(sdk, 'surface.json'), 'utf8')) as Recorded;

/** The lines that `handleError` prints for the config that is not valid. */
const NOT_VALID_ERROR =
  'ConfigError: sdkBehavior: the overrides are not valid:\n' +
  '  sdkBehavior.timeout must be an object, not a number\n' +
  '  sdkBehavior.retry.maxRetry is not a key of sdkBehavior.retry (retryableStatusCodes, maxRetries, retryOnConnectionError, retryOnTimeout, backoff)\n' +
  'Hint: Use the keys and the types that `SdkBehavior` declares. `defaultSdkBehavior()` returns the defaults.\n';

beforeAll(() => {
  mkdirSync(dir, { recursive: true });
  for (const openapi of VERSIONS) writeFileSync(specOf(openapi), JSON.stringify(documentOf(openapi)));
  writeFileSync(withKey, configSource(`sdkBehavior: ${JSON.stringify(OVERRIDES)},`));
  writeFileSync(withoutKey, configSource(''));
  writeFileSync(
    withDocUrl,
    configSource(`docUrl: 'https://docs.example.com', sdkBehavior: ${JSON.stringify(OVERRIDES)},`),
  );
  writeFileSync(notValid, configSource(`sdkBehavior: { timeout: 30, retry: { maxRetry: 5 } },`));
  // The smoke runner of `verify`: it copies the policy of the IR that `--ir` names.
  writeFileSync(
    runner,
    `import { readFileSync, writeFileSync } from 'node:fs';
const ir = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--ir') + 1], 'utf8'));
writeFileSync(${JSON.stringify(irPolicy)}, JSON.stringify(ir.sdk));
`,
  );
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('follow-up of #817: the sdkBehavior key of oagen.config', () => {
  const spec = specOf('3.1.0');

  it('generate --dry-run: the emitter gets the merged policy in ctx.spec.sdk', async () => {
    const args = ['generate', '--spec', spec, '--lang', 'policy', '--output', file('dry'), '--dry-run'];
    // The two runs do not depend on each other.
    const [overridden, plain] = await Promise.all([
      run(['--config', withKey, ...args]),
      run(['--config', withoutKey, ...args]),
    ]);
    // `timeout` and `initialDelay` are overrides. `multiplier` keeps its default beside `initialDelay`.
    expect(overridden.code).toBe(0);
    expect(overridden.stdout.trim().split('\n')).toEqual([
      'surface.json',
      'policy/timeout-30/initial-delay-0.5/multiplier-2.txt',
    ]);
    // A config without the key gives the defaults: the result of before.
    expect(plain.code).toBe(0);
    expect(plain.stdout.trim().split('\n')).toEqual([
      'surface.json',
      'policy/timeout-60/initial-delay-1/multiplier-2.txt',
    ]);
    expect(existsSync(file('dry'))).toBe(false);
  });

  it('generate: the emitter gets the whole merged policy, in ctx.spec.sdk and in the spec argument', async () => {
    const sdk = file('sdk');
    const result = await run(['--config', withKey, 'generate', '--spec', spec, '--lang', 'policy', '--output', sdk]);
    expect(result.code).toBe(0);
    const recorded = recordedIn(sdk);
    expect(recorded.sdk).toEqual(MERGED);
    expect(recorded.sdkOfSpecArgument).toEqual(MERGED);
    expect(recorded.operations).toEqual(['listPets', 'createToken']);
    expect(existsSync(resolve(sdk, 'policy/timeout-30/initial-delay-0.5/multiplier-2.txt'))).toBe(true);
  });

  it.each(ONE_VERSION)('parse (OAS %s): prints the merged policy as the sdk of the IR', async (openapi) => {
    const result = await run(['--config', withKey, 'parse', '--spec', specOf(openapi)]);
    expect(result.code).toBe(0);
    const ir = JSON.parse(result.stdout) as { sdk: SdkBehavior };
    expect(ir.sdk).toEqual(MERGED);
    // The array replaces the default. The object merges with it.
    expect(ir.sdk.retry.retryableStatusCodes).toEqual([429]);
    expect(ir.sdk.retry.backoff).toEqual({ initialDelay: 0.5, multiplier: 2, maxDelay: 8, jitterFactor: 0.5 });
  });

  it('parse: a config without the key prints the IR of a run without a config', async () => {
    const [bare, plain] = await Promise.all([
      run(['parse', '--spec', spec]),
      run(['--config', withoutKey, 'parse', '--spec', spec]),
    ]);
    expect(bare.code).toBe(0);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe(bare.stdout);
    expect((JSON.parse(bare.stdout) as { sdk: SdkBehavior }).sdk).toEqual(DEFAULTS);
  });

  it('generate --public-client, with docUrl: the surface keeps the merged policy', async () => {
    // Two steps copy the IR after the parse: `expandDocUrls` and the narrow step.
    const sdk = file('sdk-public-client');
    const result = await run([
      '--config',
      withDocUrl,
      'generate',
      '--spec',
      spec,
      '--lang',
      'policy',
      '--output',
      sdk,
      '--public-client',
    ]);
    expect(result.code).toBe(0);
    const recorded = recordedIn(sdk);
    expect(recorded.operations).toEqual(['createToken']);
    expect(recorded.sdk).toEqual(MERGED);
    expect(recorded.sdkOfSpecArgument).toEqual(MERGED);
  });

  it('verify: the overlay retry regenerates with the merged policy, and the smoke runner gets it in the IR', async () => {
    const sdk = file('sdk-verify');
    const baseline = file('baseline.json');
    const generated = await run(['--config', withKey, 'generate', '--spec', spec, '--lang', 'policy', '--output', sdk]);
    expect(generated.code).toBe(0);
    const written = recordedIn(sdk);
    expect(written.sdk).toEqual(MERGED);

    // The SDK lost `Pet`, and its record of the policy. The retry writes the SDK again.
    writeFileSync(baseline, JSON.stringify(written));
    writeFileSync(resolve(sdk, 'surface.json'), JSON.stringify({ ...written, interfaces: {}, sdk: 'lost' }));
    const result = await run([
      '--config',
      withKey,
      'verify',
      '--spec',
      spec,
      '--lang',
      'policy',
      '--output',
      sdk,
      '--api-surface',
      baseline,
      '--raw-results',
      file('smoke-results-raw.json'),
      '--smoke-runner',
      runner,
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Retry 1/3: patching 2 violation(s)...');
    expect(result.stdout).toContain('Compat: converged after 1 retry iteration(s)');
    const rewritten = recordedIn(sdk);
    expect(Object.keys(rewritten.interfaces)).toEqual(['Pet']);
    expect(rewritten.sdk).toEqual(MERGED);
    // `verify` gives the smoke scripts the IR that it parsed (`--ir`).
    expect(JSON.parse(readFileSync(irPolicy, 'utf8'))).toEqual(MERGED);
    // Two runs of the CLI, and one of the smoke runner: more time than one run gets.
  }, 60_000);

  describe('an override that is not valid stops each command that parses a spec', () => {
    // The config has a policy of the wrong type (`timeout: 30`) and a key
    // that the retry policy does not have (`maxRetry`).
    const sdk = file('sdk-not-valid');
    const surface = file('surface-of-sdk');

    beforeAll(() => {
      // An SDK for the extractor of the config, with no model.
      mkdirSync(surface, { recursive: true });
      writeFileSync(
        resolve(surface, 'surface.json'),
        JSON.stringify({
          language: 'policy',
          extractedFrom: 'sdk',
          extractedAt: '2026-01-01T00:00:00.000Z',
          classes: {},
          interfaces: {},
          typeAliases: {},
          enums: {},
          exports: {},
        }),
      );
    });

    it.each([
      ['generate', ['generate', '--spec', spec, '--lang', 'policy', '--output', sdk]],
      ['diff', ['diff', '--old', spec, '--new', specOf('3.0.3')]],
      ['resolve', ['resolve', '--spec', spec]],
      ['verify', ['verify', '--spec', spec, '--lang', 'policy', '--output', surface, '--smoke-runner', runner]],
      [
        'compat-extract --spec',
        ['compat-extract', '--sdk-path', surface, '--lang', 'policy', '--output', file('snapshot-a'), '--spec', spec],
      ],
    ])('%s', async (_name, args) => {
      mkdirSync(file('snapshot-a'), { recursive: true });
      const result = await run(['--config', notValid, ...args]);
      // A failed comparison must be distinct from a completed diff with changes.
      expect(result.code).toBe(args[0] === 'diff' ? 3 : 1);
      expect(result.stderr).toBe(NOT_VALID_ERROR);
      // No command wrote an SDK, a report or a table.
      expect(existsSync(sdk)).toBe(false);
      expect(result.stdout).not.toContain('listPets');
      expect(result.stdout).not.toContain('"changes"');
    });

    it('parse', async () => {
      // `parse` has no error handler: Node prints the error and its stack.
      const result = await run(['--config', notValid, 'parse', '--spec', spec]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(
        'sdkBehavior: the overrides are not valid:\n' +
          '  sdkBehavior.timeout must be an object, not a number\n' +
          '  sdkBehavior.retry.maxRetry is not a key of sdkBehavior.retry (',
      );
    });

    it.each([
      ['extract', ['extract', '--sdk-path', surface, '--lang', 'policy', '--output', file('extracted.json')]],
      [
        'compat-extract without --spec',
        ['compat-extract', '--sdk-path', surface, '--lang', 'policy', '--output', file('snapshot-b')],
      ],
    ])('a command that parses no spec does not read the key: %s', async (_name, args) => {
      mkdirSync(file('snapshot-b'), { recursive: true });
      const result = await run(['--config', notValid, ...args]);
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
    });
  });
});
