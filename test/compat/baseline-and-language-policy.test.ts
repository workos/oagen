import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import {
  ALL_LANGUAGE_IDS,
  getDefaultPolicy,
  languagePolicyOf,
  mergePolicy,
  resolveCompatBaseline,
  resolveCompatFailPolicy,
  withCompatPolicy,
} from '../../src/compat/policy.js';
import type { CompatPolicyHints } from '../../src/compat/policy.js';
import type { CompatConfig } from '../../src/compat/config.js';
import { diffSnapshots } from '../../src/compat/differ.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatSnapshot, LanguageId } from '../../src/compat/ir.js';
import type { ApiSurface } from '../../src/compat/types.js';
import { ConfigError } from '../../src/errors.js';

// Follow-up of #817. The config declared `compat.baselinePath` and
// `compat.languagePolicy`, the CLI declared `--compat-baseline`, and no
// command read them. `resolveCompatBaseline` now finds the baseline of the
// compat step, and `languagePolicyOf` gives the overrides of the language
// policy. The strict check of the `compat` section
// (`resolveCompatFailPolicy`) checks the two keys.

/** How a call stopped: the class of the error and its message. */
function stopOf(call: () => unknown): { name: string; message: string } | undefined {
  try {
    call();
    return undefined;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { name: error.name, message: error.message };
  }
}

const config = (value: unknown): CompatConfig => value as CompatConfig;
const BASELINE_HINT =
  'Hint: Set compat.baselinePath to the path of the baseline API surface, as a string that is not empty.';
const POLICY_HINT =
  'Hint: An entry of compat.languagePolicy has the name of a language and the hints of CompatPolicyHints, each true or false. See docs/core/compatibility-policy.md.';
const LANGUAGES =
  'The languages are "php", "python", "ruby", "go", "kotlin", "dotnet", "elixir", "rust", "ios", "node".';
const HINTS =
  'The keys are "callerUsesParamNames", "constructorOrderMatters", "methodParameterNamesArePublicApi", "constructorParameterNamesArePublicApi", "overloadsArePublicApi", "arityIsPublicApi", "parameterTypesAreStructural".';
const HINT_NAMES: (keyof CompatPolicyHints)[] = [
  'callerUsesParamNames',
  'constructorOrderMatters',
  'methodParameterNamesArePublicApi',
  'constructorParameterNamesArePublicApi',
  'overloadsArePublicApi',
  'arityIsPublicApi',
  'parameterTypesAreStructural',
];

describe('#G13 resolveCompatBaseline', () => {
  const flags = (compatBaseline?: string, apiSurface?: string) => [
    { name: '--compat-baseline', value: compatBaseline },
    { name: '--api-surface', value: apiSurface },
  ];

  it('gives no baseline when no setting names one', () => {
    expect(resolveCompatBaseline({})).toBeUndefined();
    expect(resolveCompatBaseline({ flags: [] })).toBeUndefined();
    expect(resolveCompatBaseline({ flags: flags(), config: {} })).toBeUndefined();
    expect(resolveCompatBaseline({ flags: flags(), config: { failOn: 'none', allow: [] } })).toBeUndefined();
  });

  // `--compat-baseline`, then `--api-surface`, then `compat.baselinePath`: a
  // flag comes before the config.
  it.each<{ compatBaseline?: string; apiSurface?: string; baselinePath?: string; path?: string; from?: string }>([
    {},
    { baselinePath: 'config.json', path: 'config.json', from: 'compat.baselinePath' },
    { apiSurface: 'surface.json', path: 'surface.json', from: '--api-surface' },
    { apiSurface: 'surface.json', baselinePath: 'config.json', path: 'surface.json', from: '--api-surface' },
    { compatBaseline: 'flag.json', path: 'flag.json', from: '--compat-baseline' },
    { compatBaseline: 'flag.json', baselinePath: 'config.json', path: 'flag.json', from: '--compat-baseline' },
    { compatBaseline: 'flag.json', apiSurface: 'surface.json', path: 'flag.json', from: '--compat-baseline' },
    {
      compatBaseline: 'flag.json',
      apiSurface: 'surface.json',
      baselinePath: 'config.json',
      path: 'flag.json',
      from: '--compat-baseline',
    },
  ])(
    '--compat-baseline $compatBaseline, --api-surface $apiSurface, baselinePath $baselinePath: reads $path',
    ({ compatBaseline, apiSurface, baselinePath, path, from }) => {
      const source = resolveCompatBaseline({
        flags: flags(compatBaseline, apiSurface),
        config: baselinePath === undefined ? {} : { baselinePath },
      });
      expect(source).toEqual(path === undefined ? undefined : { path, from });
    },
  );

  it('reads a flag without a value as a flag that is not there', () => {
    // `--api-surface ''` started no compat step before.
    expect(resolveCompatBaseline({ flags: flags('', '') })).toBeUndefined();
    expect(resolveCompatBaseline({ flags: flags('', 'surface.json') })).toEqual({
      path: 'surface.json',
      from: '--api-surface',
    });
    expect(resolveCompatBaseline({ flags: flags('', ''), config: { baselinePath: 'config.json' } })).toEqual({
      path: 'config.json',
      from: 'compat.baselinePath',
    });
  });

  it('reads a relative path of the config from the directory of the config file', () => {
    const from = 'compat.baselinePath';
    const at = (baselinePath: string, configDir?: string) =>
      resolveCompatBaseline({ config: { baselinePath }, configDir });
    expect(at('sdk-surface.json', '/project/config')).toEqual({ path: '/project/config/sdk-surface.json', from });
    expect(at('./sdk-surface.json', '/project/config')).toEqual({ path: '/project/config/sdk-surface.json', from });
    expect(at('../sdk-surface.json', '/project/config')).toEqual({ path: '/project/sdk-surface.json', from });
    expect(at('surfaces/node.json', '/project')).toEqual({ path: '/project/surfaces/node.json', from });
    // An absolute path does not change.
    expect(at('/other/sdk-surface.json', '/project/config')).toEqual({ path: '/other/sdk-surface.json', from });
    // A relative directory is relative to the working directory.
    expect(at('sdk-surface.json', 'config')).toEqual({ path: resolve('config', 'sdk-surface.json'), from });
    // Without the directory, the path is read as it is written.
    expect(at('sdk-surface.json')).toEqual({ path: 'sdk-surface.json', from });
  });

  it('reads a path of a flag as it is written', () => {
    for (const [compatBaseline, apiSurface, from] of [
      ['surface.json', undefined, '--compat-baseline'],
      [undefined, './surface.json', '--api-surface'],
    ] as const) {
      const source = resolveCompatBaseline({
        flags: flags(compatBaseline, apiSurface),
        config: { baselinePath: 'config.json' },
        configDir: '/project/config',
      });
      expect(source).toEqual({ path: compatBaseline ?? apiSurface, from });
    }
  });

  it.each<unknown>([5, '', ['base.json'], { node: 'base.json' }, true, false, 0])(
    'stops on a baselinePath that is no path: %j',
    (baselinePath) => {
      const stop = { name: 'ConfigError', message: `compat.baselinePath: not a path\n${BASELINE_HINT}` };
      const settings = { config: config({ baselinePath }) };
      expect(stopOf(() => resolveCompatBaseline(settings))).toEqual(stop);
      // A flag gives the baseline, and the key of the config is checked too.
      expect(stopOf(() => resolveCompatBaseline({ ...settings, flags: flags('flag.json', 'surface.json') }))).toEqual(
        stop,
      );
      // The strict check of the section has the same answer.
      expect(stopOf(() => resolveCompatFailPolicy(settings))).toEqual(stop);
    },
  );

  it.each<unknown>([null, undefined])('reads the baselinePath %j as a key that is not there', (baselinePath) => {
    const settings = { config: config({ baselinePath }) };
    expect(resolveCompatBaseline(settings)).toBeUndefined();
    expect(resolveCompatBaseline({ ...settings, flags: flags(undefined, 'surface.json') })?.path).toBe('surface.json');
    expect(resolveCompatFailPolicy(settings)).toEqual({ failOn: 'breaking', allow: [] });
  });

  // The strict check of the section reports these when a compat step runs
  // (#833). They name no baseline, so they start no compat step.
  it.each<unknown>(['base.json', ['base.json'], 1, true, null, { baselinepath: 'base.json' }])(
    'finds no baseline in a compat section that it cannot read: %j',
    (section) => {
      expect(resolveCompatBaseline({ config: config(section) })).toBeUndefined();
      expect(resolveCompatBaseline({ config: config(section), flags: flags('flag.json') })).toEqual({
        path: 'flag.json',
        from: '--compat-baseline',
      });
    },
  );
});

describe('#G13 languagePolicyOf', () => {
  it('gives no override when the config has none for the language', () => {
    for (const language of [...ALL_LANGUAGE_IDS, 'pets', 'toString', 'constructor', '__proto__', '']) {
      expect(languagePolicyOf(undefined, language)).toBeUndefined();
      expect(languagePolicyOf({}, language)).toBeUndefined();
      expect(languagePolicyOf({ languagePolicy: {} }, language)).toBeUndefined();
      expect(languagePolicyOf(config({ languagePolicy: null }), language)).toBeUndefined();
    }
  });

  it('gives the entry of the language of the run, and of no other language', () => {
    const languagePolicy = {
      node: { methodParameterNamesArePublicApi: true, parameterTypesAreStructural: false },
      php: { methodParameterNamesArePublicApi: false },
      go: {},
    };
    expect(languagePolicyOf({ languagePolicy }, 'node')).toEqual({
      methodParameterNamesArePublicApi: true,
      parameterTypesAreStructural: false,
    });
    expect(languagePolicyOf({ languagePolicy }, 'php')).toEqual({ methodParameterNamesArePublicApi: false });
    // An entry without a hint is no override.
    expect(languagePolicyOf({ languagePolicy }, 'go')).toBeUndefined();
    expect(languagePolicyOf({ languagePolicy }, 'ruby')).toBeUndefined();
    // A language of a plugin has no entry.
    expect(languagePolicyOf({ languagePolicy }, 'pets')).toBeUndefined();
    // The name of the language is compared as it is written.
    expect(languagePolicyOf({ languagePolicy }, 'Node')).toBeUndefined();
    expect(languagePolicyOf({ languagePolicy }, 'toString')).toBeUndefined();
  });

  it.each(ALL_LANGUAGE_IDS.flatMap((language) => HINT_NAMES.map((hint) => ({ language, hint }))))(
    'takes $hint for $language, as true and as false',
    ({ language, hint }) => {
      for (const value of [true, false]) {
        const overrides = languagePolicyOf({ languagePolicy: { [language]: { [hint]: value } } }, language);
        expect(overrides).toEqual({ [hint]: value });
        // The policy of the run: the default, with the one hint of the config.
        expect(mergePolicy(getDefaultPolicy(language), overrides!)).toEqual({
          ...getDefaultPolicy(language),
          [hint]: value,
        });
      }
    },
  );

  it('reads a hint that is undefined or null as a hint that is not given', () => {
    const entry = {
      methodParameterNamesArePublicApi: undefined,
      parameterTypesAreStructural: null,
      arityIsPublicApi: true,
    };
    const overrides = languagePolicyOf(config({ languagePolicy: { node: entry } }), 'node');
    expect(overrides).toEqual({ arityIsPublicApi: true });
    expect(Object.keys(overrides!)).toEqual(['arityIsPublicApi']);
    // The default of Node stays: the spread of an `undefined` value removes it.
    expect(mergePolicy(getDefaultPolicy('node'), overrides!).parameterTypesAreStructural).toBe(true);
    // An entry with no given hint is no override.
    const none = { methodParameterNamesArePublicApi: undefined, parameterTypesAreStructural: null };
    expect(languagePolicyOf(config({ languagePolicy: { node: none } }), 'node')).toBeUndefined();
    expect(languagePolicyOf(config({ languagePolicy: { node: null, php: undefined } }), 'node')).toBeUndefined();
  });

  // Before: no command read the key, so no entry was checked.
  it.each<{ name: string; languagePolicy: unknown; message: string; hint?: string }>([
    {
      name: 'a language with another spelling',
      languagePolicy: { nodejs: { methodParameterNamesArePublicApi: true } },
      message: `compat.languagePolicy: unknown language "nodejs". ${LANGUAGES}`,
    },
    {
      name: 'a language in upper case',
      languagePolicy: { Node: {}, PHP: {} },
      message: `compat.languagePolicy: unknown language "Node", "PHP". ${LANGUAGES}`,
    },
    {
      // A language of a plugin has no built-in default to override.
      name: 'a language of a plugin',
      languagePolicy: { pets: { methodParameterNamesArePublicApi: true } },
      message: `compat.languagePolicy: unknown language "pets". ${LANGUAGES}`,
    },
    {
      name: 'a name of Object.prototype',
      languagePolicy: { toString: {}, constructor: {} },
      message: `compat.languagePolicy: unknown language "toString", "constructor". ${LANGUAGES}`,
    },
    {
      name: 'a hint with another spelling',
      languagePolicy: { node: { methodParamNamesArePublicApi: true, structural: false } },
      message: `compat.languagePolicy.node: unknown key "methodParamNamesArePublicApi", "structural". ${HINTS}`,
    },
    {
      // The string is truthy: without the check, it reads as `true`.
      name: 'a hint that is the string false',
      languagePolicy: { php: { methodParameterNamesArePublicApi: 'false' } },
      message: 'compat.languagePolicy.php.methodParameterNamesArePublicApi: must be true or false',
    },
    {
      name: 'a hint that is a number',
      languagePolicy: { node: { parameterTypesAreStructural: 0 } },
      message: 'compat.languagePolicy.node.parameterTypesAreStructural: must be true or false',
    },
    {
      name: 'a hint that is an object',
      languagePolicy: { go: { arityIsPublicApi: { value: true } } },
      message: 'compat.languagePolicy.go.arityIsPublicApi: must be true or false',
    },
    {
      name: 'an entry that is true',
      languagePolicy: { node: true },
      message: 'compat.languagePolicy.node: not an object',
    },
    {
      name: 'an entry that is a list',
      languagePolicy: { node: [{ methodParameterNamesArePublicApi: true }] },
      message: 'compat.languagePolicy.node: not an object',
    },
    {
      name: 'an entry that is a string',
      languagePolicy: { ruby: 'methodParameterNamesArePublicApi' },
      message: 'compat.languagePolicy.ruby: not an object',
    },
    {
      name: 'each problem of the key, in the order of the languages',
      languagePolicy: {
        nodejs: {},
        node: { bogus: 1, methodParameterNamesArePublicApi: 'yes', arityIsPublicApi: 1 },
        php: 'none',
      },
      message: [
        `compat.languagePolicy: unknown language "nodejs". ${LANGUAGES}`,
        'compat.languagePolicy.php: not an object',
        `compat.languagePolicy.node: unknown key "bogus". ${HINTS}`,
        'compat.languagePolicy.node.methodParameterNamesArePublicApi: must be true or false',
        'compat.languagePolicy.node.arityIsPublicApi: must be true or false',
      ].join('\n'),
    },
    {
      name: 'a key that is a string',
      languagePolicy: 'node',
      message: 'compat.languagePolicy: not an object',
      hint: 'Hint: Set compat.languagePolicy to an object with one entry for each language that diverges.',
    },
    {
      name: 'a key that is a list',
      languagePolicy: [{ node: {} }],
      message: 'compat.languagePolicy: not an object',
      hint: 'Hint: Set compat.languagePolicy to an object with one entry for each language that diverges.',
    },
    {
      name: 'a key that is true',
      languagePolicy: true,
      message: 'compat.languagePolicy: not an object',
      hint: 'Hint: Set compat.languagePolicy to an object with one entry for each language that diverges.',
    },
  ])('stops on $name', ({ languagePolicy, message, hint }) => {
    const stop = { name: 'ConfigError', message: `${message}\n${hint ?? POLICY_HINT}` };
    const settings = config({ languagePolicy });
    // The key is checked as a whole: the answer is the same for each
    // language of a run, also for a language that the key does not name.
    for (const language of ['node', 'php', 'go', 'pets']) {
      expect(stopOf(() => languagePolicyOf(settings, language))).toEqual(stop);
    }
    // The strict check of the section has the same answer.
    expect(stopOf(() => resolveCompatFailPolicy({ config: settings }))).toEqual(stop);
    expect(
      stopOf(() => resolveCompatFailPolicy({ flag: { name: '--compat-fail-on', value: 'none' }, config: settings })),
    ).toEqual(stop);
  });

  it('checks the keys of the section in one order', () => {
    const all = config({
      failon: 'none',
      failOn: 'bogus',
      baselinePath: 5,
      languagePolicy: { nodejs: {} },
      allow: [{ symbol: '*', category: 'symbol_removed', reason: 'r' }],
    });
    const first = (section: Record<string, unknown>) =>
      stopOf(() => resolveCompatFailPolicy({ config: config(section) }))?.message.split('\n')[0];
    const { failon: _failon, ...known } = all as Record<string, unknown>;
    const { failOn: _failOn, ...noLevel } = known;
    const { baselinePath: _baselinePath, ...noPath } = noLevel;
    const { languagePolicy: _languagePolicy, ...noPolicy } = noPath;
    expect(first(all as Record<string, unknown>)).toContain('compat: unknown key "failon"');
    expect(first(known)).toContain('compat.failOn: unknown fail level "bogus"');
    expect(first(noLevel)).toBe('compat.baselinePath: not a path');
    expect(first(noPath)).toContain('compat.languagePolicy: unknown language "nodejs"');
    expect(first(noPolicy)).toContain('compat.allow[0]: Approval symbol "*" is too broad');
  });

  it('reads a key, an entry and a hint as a property, also when the object inherits it', () => {
    // A config can be an instance of a class, or an object with a prototype.
    const hints = Object.create({ methodParameterNamesArePublicApi: true }) as Record<string, unknown>;
    const languagePolicy = Object.create({ node: hints }) as Record<string, unknown>;
    const section = Object.create({ languagePolicy, baselinePath: 'inherited.json' }) as CompatConfig;
    expect(languagePolicyOf(section, 'node')).toEqual({ methodParameterNamesArePublicApi: true });
    expect(languagePolicyOf(section, 'php')).toBeUndefined();
    expect(resolveCompatBaseline({ config: section })).toEqual({
      path: 'inherited.json',
      from: 'compat.baselinePath',
    });
    // A name of `Object.prototype` is no language, and it gives no entry.
    for (const language of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      expect(languagePolicyOf(section, language)).toBeUndefined();
      expect(languagePolicyOf({ languagePolicy: { node: { arityIsPublicApi: true } } }, language)).toBeUndefined();
    }
  });

  it('does not read a compat section that is no object', () => {
    // The strict check of the section reports it (#833).
    for (const section of ['node', ['node'], 1, true, null]) {
      expect(languagePolicyOf(config(section), 'node')).toBeUndefined();
    }
  });
});

describe('#G13 withCompatPolicy', () => {
  const surface = (language: string): ApiSurface => ({
    language,
    extractedFrom: 'sdk',
    extractedAt: '2026-01-01T00:00:00Z',
    classes: {
      Pets: {
        name: 'Pets',
        methods: {
          list: [
            {
              name: 'list',
              params: [{ name: 'limit', type: 'string', optional: true }],
              returnType: 'void',
              async: true,
            },
          ],
        },
        properties: {},
        constructorParams: [{ name: 'apiKey', type: 'string', optional: false }],
      },
    },
    interfaces: { Pet: { name: 'Pet', fields: { id: { name: 'id', type: 'string', optional: false } }, extends: [] } },
    typeAliases: {},
    enums: {},
    exports: {},
  });
  /** For each symbol with parameters: is the name of its parameters public? */
  const publicNames = (snapshot: CompatSnapshot) =>
    Object.fromEntries(
      snapshot.symbols
        .filter((symbol) => symbol.parameters)
        .map((symbol) => [symbol.fqName, symbol.parameters!.map((p) => p.sensitivity.publicName)]),
    );

  it.each([
    { method: true, constructor: true },
    { method: true, constructor: false },
    { method: false, constructor: true },
    { method: false, constructor: false },
  ])('takes the name sensitivity of a parameter from the hint of its owner: %j', ({ method, constructor }) => {
    for (const language of ALL_LANGUAGE_IDS) {
      const recorded = apiSurfaceToSnapshot(surface(language));
      const policy = mergePolicy(getDefaultPolicy(language), {
        methodParameterNamesArePublicApi: method,
        constructorParameterNamesArePublicApi: constructor,
      });
      const result = withCompatPolicy(recorded, policy);
      expect(publicNames(result)).toEqual({ 'Pets.constructor': [constructor], 'Pets.list': [method] });
      expect(result.policies).toEqual(policy);
      // The other keys of a parameter and of the snapshot do not change.
      expect(result.symbols.map((s) => ({ ...s, parameters: undefined }))).toEqual(
        recorded.symbols.map((s) => ({ ...s, parameters: undefined })),
      );
      const [parameter] = result.symbols.find((s) => s.fqName === 'Pets.list')!.parameters!;
      expect(parameter).toEqual({
        ...recorded.symbols.find((s) => s.fqName === 'Pets.list')!.parameters![0],
        sensitivity: { order: parameter.sensitivity.order, publicName: method, requiredness: true, type: true },
      });
    }
  });

  it('does not change the snapshot that it gets', () => {
    const recorded = apiSurfaceToSnapshot(surface('php'));
    const before = JSON.stringify(recorded);
    const policy = mergePolicy(getDefaultPolicy('php'), { methodParameterNamesArePublicApi: false });
    const result = withCompatPolicy(recorded, policy);
    expect(JSON.stringify(recorded)).toBe(before);
    expect(publicNames(recorded)['Pets.list']).toEqual([true]);
    expect(publicNames(result)['Pets.list']).toEqual([false]);
    // A symbol without parameters is the same object.
    const pet = recorded.symbols.find((s) => s.fqName === 'Pet');
    expect(result.symbols.find((s) => s.fqName === 'Pet')).toBe(pet);
  });

  it('gives a policy with no hint a name that is not public', () => {
    // A language of a plugin has an empty default policy.
    const result = withCompatPolicy(apiSurfaceToSnapshot(surface('pets')), {} as CompatPolicyHints);
    expect(publicNames(result)).toEqual({ 'Pets.constructor': [false], 'Pets.list': [false] });
  });

  // Why the step is there: the classifier reads the flag of the snapshot
  // before the policy, and the snapshot has the flag of the default policy.
  it.each(ALL_LANGUAGE_IDS)('lets an override to false apply to a renamed parameter in %s', (language: LanguageId) => {
    const renamed = surface(language);
    renamed.classes.Pets.methods.list[0].params[0].name = 'max';
    const baseline = apiSurfaceToSnapshot(surface(language));
    const candidate = apiSurfaceToSnapshot(renamed);
    const severities = (policy: CompatPolicyHints, withPolicy: boolean) =>
      diffSnapshots(
        withPolicy ? withCompatPolicy(baseline, policy) : baseline,
        withPolicy ? withCompatPolicy(candidate, policy) : candidate,
        policy,
      ).changes.map((change) => `${change.category} ${change.severity}`);
    const defaults = getDefaultPolicy(language);
    const off = mergePolicy(defaults, { methodParameterNamesArePublicApi: false });
    const on = mergePolicy(defaults, { methodParameterNamesArePublicApi: true });
    // With the step, the hint of the policy decides.
    expect(severities(off, true)).toEqual(['parameter_renamed soft-risk']);
    expect(severities(on, true)).toEqual(['parameter_renamed breaking']);
    // Without the step, the default of the language decides when it is `true`.
    const defaultIsPublic = defaults.methodParameterNamesArePublicApi;
    expect(severities(off, false)).toEqual([`parameter_renamed ${defaultIsPublic ? 'breaking' : 'soft-risk'}`]);
    expect(severities(on, false)).toEqual(['parameter_renamed breaking']);
    // The default policy gives the same result with and without the step.
    expect(severities(defaults, true)).toEqual(severities(defaults, false));
  });
});
