import { describe, it, expect } from 'vitest';
import { COMPAT_FAIL_LEVELS, applyCompatFailPolicy, resolveCompatFailPolicy } from '../../src/compat/policy.js';
import type { CompatFailPolicy } from '../../src/compat/policy.js';
import type { CompatApproval, CompatChangeSeverity, CompatConfig, CompatFailLevel } from '../../src/compat/config.js';
import type { ClassifiedChange } from '../../src/compat/classify.js';
import { CommandError, ConfigError } from '../../src/errors.js';

// Follow-up of #817. `verify` read `compat.failOn`, `--compat-fail-on` and
// `compat.allow`, and did not use them for its exit code. One function now
// makes the fail policy from the settings (`resolveCompatFailPolicy`), and
// one function applies it (`applyCompatFailPolicy`). `verify` and
// `compat-diff` ask the two.

function change(
  symbol: string,
  severity: CompatChangeSeverity,
  overrides?: Partial<ClassifiedChange>,
): ClassifiedChange {
  return {
    category:
      severity === 'breaking'
        ? 'symbol_removed'
        : severity === 'soft-risk'
          ? 'parameter_added_non_terminal_optional'
          : 'symbol_added',
    severity,
    symbol,
    conceptualChangeId: `chg_${symbol.toLowerCase()}`,
    provenance: 'unknown',
    old: {},
    new: {},
    message: `${symbol} changed`,
    ...overrides,
  };
}

const approval = (symbol: string, overrides?: Partial<CompatApproval>): CompatApproval => ({
  symbol,
  category: 'symbol_removed',
  reason: 'The symbol is removed on purpose.',
  ...overrides,
});

const policy = (failOn: CompatFailLevel, allow: CompatApproval[] = []): CompatFailPolicy => ({ failOn, allow });

/** How a call stopped: the class of the error, its exit code and its message. */
function stopOf(call: () => unknown): { name: string; exitCode?: number; message: string } | undefined {
  try {
    call();
    return undefined;
  } catch (error) {
    if (!(error instanceof CommandError || error instanceof ConfigError)) throw error;
    return {
      name: error.name,
      ...(error instanceof CommandError ? { exitCode: error.exitCode } : {}),
      message: error.message,
    };
  }
}

describe('#G12 resolveCompatFailPolicy', () => {
  it('has the three levels of the docs', () => {
    expect(COMPAT_FAIL_LEVELS).toEqual(['none', 'breaking', 'soft-risk']);
  });

  it('fails on each breaking change when no setting is there', () => {
    expect(resolveCompatFailPolicy()).toEqual({ failOn: 'breaking', allow: [] });
    expect(resolveCompatFailPolicy({})).toEqual({ failOn: 'breaking', allow: [] });
    expect(resolveCompatFailPolicy({ flag: { name: '--compat-fail-on', value: undefined }, config: {} })).toEqual({
      failOn: 'breaking',
      allow: [],
    });
  });

  // The flag comes before the config, and the config comes before the default.
  it.each<{ flag?: CompatFailLevel; config?: CompatFailLevel; level: CompatFailLevel }>([
    { level: 'breaking' },
    { config: 'none', level: 'none' },
    { config: 'breaking', level: 'breaking' },
    { config: 'soft-risk', level: 'soft-risk' },
    { flag: 'none', level: 'none' },
    { flag: 'none', config: 'none', level: 'none' },
    { flag: 'none', config: 'breaking', level: 'none' },
    { flag: 'none', config: 'soft-risk', level: 'none' },
    { flag: 'breaking', level: 'breaking' },
    { flag: 'breaking', config: 'none', level: 'breaking' },
    { flag: 'breaking', config: 'breaking', level: 'breaking' },
    { flag: 'breaking', config: 'soft-risk', level: 'breaking' },
    { flag: 'soft-risk', level: 'soft-risk' },
    { flag: 'soft-risk', config: 'none', level: 'soft-risk' },
    { flag: 'soft-risk', config: 'breaking', level: 'soft-risk' },
    { flag: 'soft-risk', config: 'soft-risk', level: 'soft-risk' },
  ])('flag $flag, config $config: the level is $level', ({ flag, config, level }) => {
    const resolved = resolveCompatFailPolicy({
      flag: { name: '--compat-fail-on', value: flag },
      config: config ? { failOn: config } : undefined,
    });
    expect(resolved.failOn).toBe(level);
  });

  it('reads a level of null in the config as no setting', () => {
    const config = { failOn: null, allow: null } as unknown as CompatConfig;
    expect(resolveCompatFailPolicy({ config })).toEqual({ failOn: 'breaking', allow: [] });
  });

  // Before: each of these was read as `breaking`.
  it.each(['bogus', '', 'None', 'BREAKING', 'soft_risk', 'softRisk', ' none', 'additive'])(
    'stops on the unknown level %j of a flag',
    (value) => {
      expect(stopOf(() => resolveCompatFailPolicy({ flag: { name: '--compat-fail-on', value } }))).toEqual({
        name: 'CommandError',
        exitCode: 1,
        message: `error: --compat-fail-on: unknown fail level ${JSON.stringify(value)}. The levels are "none", "breaking", "soft-risk".`,
      });
    },
  );

  it('names the flag of the command in the error', () => {
    expect(stopOf(() => resolveCompatFailPolicy({ flag: { name: '--fail-on', value: 'bogus' } }))?.message).toBe(
      'error: --fail-on: unknown fail level "bogus". The levels are "none", "breaking", "soft-risk".',
    );
  });

  it.each<unknown>(['bogus', '', 'None', 3, true, ['none'], {}])(
    'stops on the unknown level %j of the config',
    (value) => {
      const config = { failOn: value } as CompatConfig;
      const shown = typeof value === 'string' ? JSON.stringify(value) : String(value);
      const stop = {
        name: 'ConfigError',
        message: `compat.failOn: unknown fail level ${shown}. The levels are "none", "breaking", "soft-risk".`,
      };
      expect(stopOf(() => resolveCompatFailPolicy({ config }))).toEqual(stop);
      // The flag gives the level, and the level of the config is checked too.
      expect(
        stopOf(() => resolveCompatFailPolicy({ flag: { name: '--compat-fail-on', value: 'none' }, config })),
      ).toEqual(stop);
    },
  );

  it('gives the approvals of the config', () => {
    const allow = [
      approval('Pet'),
      approval('Pets.list', { category: 'parameter_renamed', approved: false }),
      approval('Pet.id', { approved: true, appliesTo: ['node', 'php'], match: { member: 'id' } }),
      approval('Toy', { appliesTo: 'all-impacted-languages', match: {}, issue: 'SDK-1', expiresAfterVersion: '2.0.0' }),
    ];
    expect(resolveCompatFailPolicy({ config: { allow } }).allow).toEqual(allow);
    expect(resolveCompatFailPolicy({ config: { allow: [] } }).allow).toEqual([]);
  });

  // The docs say that validation rejects these approvals.
  it.each<{ name: string; allow: unknown; message: string }>([
    {
      name: 'an approval without a reason',
      allow: [approval('Pet'), approval('Pet.id', { reason: '' })],
      message: 'compat.allow[1]: Approval must include a reason',
    },
    {
      name: 'an approval with a blank reason',
      allow: [approval('Pet', { reason: '   ' })],
      message: 'compat.allow[0]: Approval must include a reason',
    },
    {
      name: 'a wildcard symbol',
      allow: [approval('*')],
      message: 'compat.allow[0]: Approval symbol "*" is too broad — must target a specific symbol',
    },
    {
      name: 'a wildcard for the members of a class',
      allow: [approval('Pets.*'), approval('Acme\\Pets::*')],
      message:
        'compat.allow[0]: Approval symbol "Pets.*" is too broad — must target a specific symbol\n' +
        'compat.allow[1]: Approval symbol "Acme\\Pets::*" is too broad — must target a specific symbol',
    },
    {
      name: 'an approval without a symbol, a category and a reason',
      allow: [{}],
      message:
        'compat.allow[0]: Approval must target a specific symbol\n' +
        'compat.allow[0]: Approval must specify a change category\n' +
        'compat.allow[0]: Approval must include a reason',
    },
    {
      name: 'keys that are not strings',
      allow: [{ symbol: 1, category: ['symbol_removed'], reason: true }],
      message:
        'compat.allow[0]: Approval "symbol" must be a string\n' +
        'compat.allow[0]: Approval "category" must be a string\n' +
        'compat.allow[0]: Approval "reason" must be a string',
    },
    {
      name: 'keys of the scope with a wrong type',
      allow: [
        { ...approval('Pet'), approved: 'false' },
        { ...approval('Pet'), appliesTo: 'node' },
        { ...approval('Pet'), appliesTo: ['node', 1] },
        { ...approval('Pet'), match: 'id' },
        { ...approval('Pet'), approved: 0, appliesTo: {}, match: ['id'] },
      ],
      message:
        'compat.allow[0]: Approval "approved" must be true or false\n' +
        'compat.allow[1]: Approval "appliesTo" must be a list of languages or "all-impacted-languages"\n' +
        'compat.allow[2]: Approval "appliesTo" must be a list of languages or "all-impacted-languages"\n' +
        'compat.allow[3]: Approval "match" must be an object\n' +
        'compat.allow[4]: Approval "approved" must be true or false\n' +
        'compat.allow[4]: Approval "appliesTo" must be a list of languages or "all-impacted-languages"\n' +
        'compat.allow[4]: Approval "match" must be an object',
    },
    {
      // The matcher reads these values as absent: the approval then matches
      // each change of the symbol and the category.
      name: 'a match value that is not a string with text',
      allow: [
        { ...approval('Pet'), match: { parameter: false } },
        { ...approval('Pet'), match: { oldName: null } },
        { ...approval('Pet'), match: { parameter: '', member: 0, newName: ['id'] } },
      ],
      message:
        'compat.allow[0]: Approval "match.parameter" must be a string that is not empty\n' +
        'compat.allow[1]: Approval "match.oldName" must be a string that is not empty\n' +
        'compat.allow[2]: Approval "match.parameter" must be a string that is not empty\n' +
        'compat.allow[2]: Approval "match.member" must be a string that is not empty\n' +
        'compat.allow[2]: Approval "match.newName" must be a string that is not empty',
    },
    {
      // The matcher does not read these keys: the approval is not narrow.
      name: 'a key with another spelling',
      allow: [
        { ...approval('Pet'), appliesto: ['go'] },
        { ...approval('Pet'), aproved: false, matches: { parameter: 'id' } },
        { ...approval('Pet'), match: { paramter: 'id', parameter: 'id' } },
      ],
      message:
        'compat.allow[0]: Approval has the unknown key "appliesto"\n' +
        'compat.allow[1]: Approval has the unknown key "aproved"\n' +
        'compat.allow[1]: Approval has the unknown key "matches"\n' +
        'compat.allow[2]: Approval "match" has the unknown key "paramter"',
    },
    {
      name: 'entries that are not objects',
      allow: ['Pet', null, [approval('Pet')]],
      message:
        'compat.allow[0]: Approval must be an object\n' +
        'compat.allow[1]: Approval must be an object\n' +
        'compat.allow[2]: Approval must be an object',
    },
  ])('stops on $name', ({ allow, message }) => {
    const config = { allow } as CompatConfig;
    expect(stopOf(() => resolveCompatFailPolicy({ config }))).toEqual({
      name: 'ConfigError',
      message:
        `${message}\n` +
        'Hint: An approval names one symbol (no wildcard) and one category, and gives a reason. See docs/core/compatibility-policy.md.',
    });
  });

  it.each<unknown>([approval('Pet'), 'Pet', 1])('stops on compat.allow that is no list: %j', (allow) => {
    const config = { allow } as CompatConfig;
    expect(stopOf(() => resolveCompatFailPolicy({ config }))).toEqual({
      name: 'ConfigError',
      message: 'compat.allow: not a list of approvals\nHint: Set compat.allow to an array of approvals.',
    });
  });

  // Before: the key was not read, and the level was `breaking`.
  it('stops on a key that the compat section does not have', () => {
    const config = { failon: 'soft-risk', alow: [] } as unknown as CompatConfig;
    expect(stopOf(() => resolveCompatFailPolicy({ config }))).toEqual({
      name: 'ConfigError',
      message:
        'compat: unknown key "failon", "alow". The keys are "failOn", "reportPath", "explain", "baselinePath", "languagePolicy", "allow".',
    });
    // Each key of the section is known, also the keys that this function does not read.
    const all: CompatConfig = {
      failOn: 'none',
      reportPath: 'report.json',
      explain: true,
      baselinePath: 'baseline.json',
      languagePolicy: { node: { arityIsPublicApi: true } },
      allow: [],
    };
    expect(resolveCompatFailPolicy({ config: all })).toEqual({ failOn: 'none', allow: [] });
  });

  it.each<unknown>(['none', ['none'], 1, true])('stops on a compat section that is no object: %j', (config) => {
    expect(stopOf(() => resolveCompatFailPolicy({ config: config as CompatConfig }))).toEqual({
      name: 'ConfigError',
      message: 'compat: not an object\nHint: Set compat to an object with the keys of CompatConfig.',
    });
  });

  it('checks the flag, then the keys and the level of the config, then the approvals', () => {
    const config = { failOn: 'bogus', allow: [approval('*')] } as unknown as CompatConfig;
    const flag = { name: '--compat-fail-on', value: 'nope' };
    expect(stopOf(() => resolveCompatFailPolicy({ flag, config }))?.message).toContain('--compat-fail-on');
    expect(
      stopOf(() => resolveCompatFailPolicy({ config: { ...config, failon: 'none' } as CompatConfig }))?.message,
    ).toContain('unknown key "failon"');
    expect(stopOf(() => resolveCompatFailPolicy({ config }))?.message).toContain('compat.failOn');
    expect(stopOf(() => resolveCompatFailPolicy({ config: { allow: config.allow } }))?.message).toContain(
      'compat.allow[0]',
    );
  });
});

describe('#G12 applyCompatFailPolicy', () => {
  const breaking = change('Pet', 'breaking');
  const softRisk = change('Pets.list', 'soft-risk');
  const additive = change('Toy', 'additive');
  const all = [breaking, softRisk, additive];

  // The table of `docs/core/verify-compat.md`.
  it.each<{ failOn: CompatFailLevel; failing: ClassifiedChange[] }>([
    { failOn: 'none', failing: [] },
    { failOn: 'breaking', failing: [breaking] },
    { failOn: 'soft-risk', failing: [breaking, softRisk] },
  ])('with the level $failOn, the changes at the level fail', ({ failOn, failing }) => {
    expect(applyCompatFailPolicy(all, policy(failOn), 'node')).toEqual({ failing, approved: [] });
  });

  // The default policy decides as `verify` and `compat-diff` did before.
  it('decides with the default policy as the commands did before', () => {
    const before = (changes: ClassifiedChange[]) => changes.every((c) => c.severity !== 'breaking');
    const sets = [
      [],
      [additive],
      [softRisk],
      [breaking],
      [softRisk, additive],
      all,
      [breaking, change('Owner', 'breaking')],
    ];
    for (const changes of sets) {
      const { failing, approved } = applyCompatFailPolicy(changes, resolveCompatFailPolicy(), 'node');
      expect(failing.length === 0, JSON.stringify(changes.map((c) => c.symbol))).toBe(before(changes));
      expect(failing).toEqual(changes.filter((c) => c.severity === 'breaking'));
      expect(approved).toEqual([]);
    }
  });

  it.each<CompatFailLevel>(['none', 'breaking', 'soft-risk'])(
    'with the level %s, an approved change does not fail',
    (failOn) => {
      const allow = [approval('Pet'), approval('Pets.list', { category: 'parameter_added_non_terminal_optional' })];
      expect(applyCompatFailPolicy(all, policy(failOn, allow), 'node')).toEqual({
        failing: [],
        approved: [breaking, softRisk],
      });
    },
  );

  it('fails on the changes that no approval matches', () => {
    const owner = change('Owner', 'breaking');
    const verdict = applyCompatFailPolicy([breaking, owner, softRisk], policy('soft-risk', [approval('Pet')]), 'node');
    expect(verdict).toEqual({ failing: [owner, softRisk], approved: [breaking] });
  });

  it('gives each approved change, also below the fail level', () => {
    const allow = [approval('Pets.list', { category: 'parameter_added_non_terminal_optional' })];
    expect(applyCompatFailPolicy(all, policy('breaking', allow), 'node')).toEqual({
      failing: [breaking],
      approved: [softRisk],
    });
  });

  it.each<{ name: string; allow: CompatApproval; language: string | undefined; approved: boolean }>([
    { name: 'no appliesTo', allow: approval('Pet'), language: 'node', approved: true },
    {
      name: 'no appliesTo, a language that is no LanguageId',
      allow: approval('Pet'),
      language: 'pets',
      approved: true,
    },
    { name: 'no appliesTo, no language', allow: approval('Pet'), language: undefined, approved: true },
    {
      name: 'all-impacted-languages',
      allow: approval('Pet', { appliesTo: 'all-impacted-languages' }),
      language: 'pets',
      approved: true,
    },
    {
      name: 'the language of the run',
      allow: approval('Pet', { appliesTo: ['go', 'node'] }),
      language: 'node',
      approved: true,
    },
    { name: 'another language', allow: approval('Pet', { appliesTo: ['go'] }), language: 'node', approved: false },
    {
      name: 'a list of languages, a language that is no LanguageId',
      allow: approval('Pet', { appliesTo: ['node'] }),
      language: 'pets',
      approved: false,
    },
    {
      name: 'a list of languages, no language',
      allow: approval('Pet', { appliesTo: ['node'] }),
      language: undefined,
      approved: false,
    },
    { name: 'approved: false', allow: approval('Pet', { approved: false }), language: 'node', approved: false },
    { name: 'approved: true', allow: approval('Pet', { approved: true }), language: 'node', approved: true },
    { name: 'another symbol', allow: approval('Pet.id'), language: 'node', approved: false },
    {
      name: 'another category',
      allow: approval('Pet', { category: 'symbol_renamed' }),
      language: 'node',
      approved: false,
    },
  ])('approval with $name: approved is $approved', ({ allow, language, approved }) => {
    const verdict = applyCompatFailPolicy([breaking], policy('breaking', [allow]), language);
    expect(verdict).toEqual(approved ? { failing: [], approved: [breaking] } : { failing: [breaking], approved: [] });
  });

  it('reads the match of an approval', () => {
    const renamed = change('Pets.list', 'breaking', {
      category: 'parameter_renamed',
      old: { parameter: 'max' },
      new: { parameter: 'limit' },
    });
    const allow = (parameter: string) => [
      approval('Pets.list', { category: 'parameter_renamed', match: { parameter } }),
    ];
    expect(applyCompatFailPolicy([renamed], policy('breaking', allow('max')), 'node').failing).toEqual([]);
    expect(applyCompatFailPolicy([renamed], policy('breaking', allow('cursor')), 'node').failing).toEqual([renamed]);
  });

  it('keeps the order of the changes, and changes no input', () => {
    const owner = change('Owner', 'breaking');
    const changes = Object.freeze([softRisk, owner, additive, breaking]);
    const allow = Object.freeze([approval('Owner')]);
    const verdict = applyCompatFailPolicy(changes, { failOn: 'soft-risk', allow }, 'node');
    expect(verdict).toEqual({ failing: [softRisk, breaking], approved: [owner] });
    expect(changes).toEqual([softRisk, owner, additive, breaking]);
  });
});
