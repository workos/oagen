/**
 * Language-aware compatibility policy.
 *
 * Defines which aspects of the public API surface are breaking in each
 * language. Built-in defaults capture language semantics (e.g., PHP has
 * named arguments, Go does not). Config overrides allow per-SDK divergence.
 *
 * The fail policy is here too: it says which of the classified changes fail
 * a command (`resolveCompatFailPolicy`, `applyCompatFailPolicy`).
 */

import { CommandError, ConfigError } from '../errors.js';
import type { LanguageId } from './ir.js';
import type { ClassifiedChange } from './classify.js';
import type { CompatApproval, CompatConfig, CompatFailLevel } from './config.js';
import { severityMeetsThreshold } from './config.js';
import { unapprovedChanges, validateApproval } from './approvals.js';

/** Policy hints that determine what constitutes a breaking change. */
export interface CompatPolicyHints {
  /** Callers reference parameter names at the call site (PHP named args, Python/Ruby keyword args, Kotlin/C# named args). */
  callerUsesParamNames: boolean;
  /** Constructor positional order is part of the public API. */
  constructorOrderMatters: boolean;
  /** Method parameter names are visible to callers. */
  methodParameterNamesArePublicApi: boolean;
  /** Constructor parameter names are visible to callers. */
  constructorParameterNamesArePublicApi: boolean;
  /** Method overload sets are part of the public API (Kotlin, C#). */
  overloadsArePublicApi: boolean;
  /** Function arity is part of the public API (Elixir, Go). */
  arityIsPublicApi: boolean;
  /**
   * A parameter's type is checked by shape: a value is accepted for it when
   * it has the members the type asks for, whatever type the value was
   * declared as, and may be written in place as an object literal
   * (TypeScript's interfaces and object types). `false` where a value is
   * accepted by the type it was declared as: a class, a struct.
   *
   * It decides how a retyped parameter (`parameter_type_narrowed`) is found
   * to accept every argument callers pass today: by the two types' members
   * and by a union's members where this is `true`, by a declared supertype
   * alone where it is `false`. Optional, unlike the other hints: a snapshot
   * written before the key existed does not carry it, and a policy that does
   * not state it credits neither rule, so such a retype stays breaking.
   */
  parameterTypesAreStructural?: boolean;
}

/** Built-in language defaults. Each states every hint. */
const LANGUAGE_DEFAULTS: Record<LanguageId, Required<CompatPolicyHints>> = {
  php: {
    callerUsesParamNames: true,
    constructorOrderMatters: true,
    methodParameterNamesArePublicApi: true,
    constructorParameterNamesArePublicApi: true,
    overloadsArePublicApi: false,
    arityIsPublicApi: false,
    parameterTypesAreStructural: false,
  },
  python: {
    callerUsesParamNames: true,
    constructorOrderMatters: true,
    methodParameterNamesArePublicApi: true,
    constructorParameterNamesArePublicApi: true,
    overloadsArePublicApi: false,
    arityIsPublicApi: false,
    parameterTypesAreStructural: false,
  },
  ruby: {
    callerUsesParamNames: true,
    constructorOrderMatters: true,
    methodParameterNamesArePublicApi: true,
    constructorParameterNamesArePublicApi: true,
    overloadsArePublicApi: false,
    arityIsPublicApi: false,
    parameterTypesAreStructural: false,
  },
  go: {
    callerUsesParamNames: false,
    constructorOrderMatters: true,
    methodParameterNamesArePublicApi: false,
    constructorParameterNamesArePublicApi: false,
    overloadsArePublicApi: false,
    arityIsPublicApi: true,
    parameterTypesAreStructural: false,
  },
  kotlin: {
    callerUsesParamNames: true,
    constructorOrderMatters: false,
    methodParameterNamesArePublicApi: true,
    constructorParameterNamesArePublicApi: true,
    overloadsArePublicApi: true,
    arityIsPublicApi: false,
    parameterTypesAreStructural: false,
  },
  dotnet: {
    callerUsesParamNames: true,
    constructorOrderMatters: false,
    methodParameterNamesArePublicApi: true,
    constructorParameterNamesArePublicApi: true,
    overloadsArePublicApi: true,
    arityIsPublicApi: false,
    parameterTypesAreStructural: false,
  },
  elixir: {
    callerUsesParamNames: true,
    constructorOrderMatters: false,
    methodParameterNamesArePublicApi: true,
    constructorParameterNamesArePublicApi: false,
    overloadsArePublicApi: false,
    arityIsPublicApi: true,
    parameterTypesAreStructural: false,
  },
  rust: {
    callerUsesParamNames: false,
    constructorOrderMatters: true,
    methodParameterNamesArePublicApi: false,
    constructorParameterNamesArePublicApi: false,
    overloadsArePublicApi: false,
    arityIsPublicApi: true,
    parameterTypesAreStructural: false,
  },
  // Swift: argument labels are mandatory and order-sensitive at the call
  // site, so both names and positions are public API. Overloading is legal.
  ios: {
    callerUsesParamNames: true,
    constructorOrderMatters: true,
    methodParameterNamesArePublicApi: true,
    constructorParameterNamesArePublicApi: true,
    overloadsArePublicApi: true,
    arityIsPublicApi: false,
    parameterTypesAreStructural: false,
  },
  node: {
    callerUsesParamNames: false,
    constructorOrderMatters: false,
    methodParameterNamesArePublicApi: false,
    constructorParameterNamesArePublicApi: false,
    overloadsArePublicApi: false,
    arityIsPublicApi: false,
    parameterTypesAreStructural: true,
  },
};

/** Get the built-in default policy for a language. */
export function getDefaultPolicy(language: LanguageId): CompatPolicyHints {
  return { ...LANGUAGE_DEFAULTS[language] };
}

/** Merge user overrides onto language defaults. Only provided keys are overridden. */
export function mergePolicy(defaults: CompatPolicyHints, overrides: Partial<CompatPolicyHints>): CompatPolicyHints {
  return { ...defaults, ...overrides };
}

/** All supported language IDs. */
export const ALL_LANGUAGE_IDS: readonly LanguageId[] = Object.keys(LANGUAGE_DEFAULTS) as LanguageId[];

// ---------------------------------------------------------------------------
// Fail policy
// ---------------------------------------------------------------------------

/** Each fail level, from the level that fails for no change to the strictest level. */
export const COMPAT_FAIL_LEVELS: readonly CompatFailLevel[] = ['none', 'breaking', 'soft-risk'];

/**
 * The policy that says which compat changes fail a command: the fail level
 * and the approvals. `resolveCompatFailPolicy` makes it from the settings of
 * a run. Each command that reports compat changes gives it to
 * `applyCompatFailPolicy`, so the commands cannot decide in different ways.
 */
export interface CompatFailPolicy {
  /** The fail level. A change is at the level when `severityMeetsThreshold` says so. */
  failOn: CompatFailLevel;
  /** The approvals (`compat.allow`). A change that an approval matches does not fail the command. */
  allow: readonly CompatApproval[];
}

/** What a fail policy says about the changes of one run. */
export interface CompatVerdict {
  /** The changes that fail the command: each is at the fail level, and no approval matches it. */
  failing: ClassifiedChange[];
  /** The changes that an approval matches, of each severity. */
  approved: ClassifiedChange[];
}

/**
 * Make the fail policy of a run from its settings.
 *
 * The fail level is the value of the flag. Without a flag, it is
 * `compat.failOn` of the config. Without the two, it is `breaking`: each
 * breaking change fails the command. The approvals are `compat.allow`.
 *
 * A setting that the command cannot read as it is written stops the command.
 * If not, an error in the config makes the check weaker with no message: a
 * key with another spelling is not read, and a value of another type is read
 * as absent. These settings stop the command:
 *
 * - a level that is not in `COMPAT_FAIL_LEVELS`. The level of the config is
 *   checked when the flag gives the level, too;
 * - a key that `CompatConfig` does not have (`failon`);
 * - an approval that `validateApproval` rejects (a wildcard symbol, no
 *   reason), and an approval that the matcher cannot read as it is written
 *   (see `approvalProblems`).
 *
 * @param settings.flag The flag of the command that gives the level, with
 *   its name for the error message.
 * @param settings.config The `compat` section of the config.
 */
export function resolveCompatFailPolicy(
  settings: {
    flag?: { name: string; value: string | undefined };
    config?: CompatConfig;
  } = {},
): CompatFailPolicy {
  const { flag } = settings;
  const fromFlag = failLevelOf(flag?.value, (text) => new CommandError(`error: ${flag?.name}: ${text}`, '', 1));
  const config = checkedSection(settings.config);
  const fromConfig = failLevelOf(config.failOn, (text) => new ConfigError(`compat.failOn: ${text}`, ''));
  return { failOn: fromFlag ?? fromConfig ?? 'breaking', allow: checkedApprovals(config.allow) };
}

// The keys that the config can have. The compiler stops when one of the
// types gets a key that its list does not have.
const COMPAT_KEYS: Record<keyof CompatConfig, true> = {
  failOn: true,
  reportPath: true,
  explain: true,
  baselinePath: true,
  languagePolicy: true,
  allow: true,
};
const APPROVAL_KEYS: Record<keyof CompatApproval, true> = {
  symbol: true,
  category: true,
  appliesTo: true,
  match: true,
  allowedReleaseLevel: true,
  reason: true,
  issue: true,
  expiresAfterVersion: true,
  approved: true,
};
const MATCH_KEYS: Record<keyof NonNullable<CompatApproval['match']>, true> = {
  parameter: true,
  member: true,
  oldName: true,
  newName: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The keys of `value` that `known` does not have. */
function unknownKeys(value: Record<string, unknown>, known: Record<string, true>): string[] {
  return Object.keys(value).filter((key) => !Object.hasOwn(known, key));
}

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

/** The `compat` section as an object with known keys only, or a `ConfigError`. */
function checkedSection(config: unknown): Record<string, unknown> {
  if (config === undefined || config === null) return {};
  if (!isRecord(config))
    throw new ConfigError('compat: not an object', 'Set compat to an object with the keys of CompatConfig.');
  const unknown = unknownKeys(config, COMPAT_KEYS);
  if (unknown.length > 0) {
    throw new ConfigError(
      `compat: unknown key ${quoted(unknown)}. The keys are ${quoted(Object.keys(COMPAT_KEYS))}.`,
      '',
    );
  }
  return config;
}

/** The fail level that one setting gives, or nothing when the setting is not there. */
function failLevelOf(value: unknown, stop: (text: string) => Error): CompatFailLevel | undefined {
  if (value === undefined || value === null) return undefined;
  const level = COMPAT_FAIL_LEVELS.find((known) => known === value);
  if (level === undefined) {
    const shown = typeof value === 'string' ? JSON.stringify(value) : String(value);
    throw stop(`unknown fail level ${shown}. The levels are ${quoted(COMPAT_FAIL_LEVELS)}.`);
  }
  return level;
}

/** `compat.allow` as a list of approvals, or a `ConfigError` that names each entry that is not valid. */
function checkedApprovals(allow: unknown): CompatApproval[] {
  if (allow === undefined || allow === null) return [];
  if (!Array.isArray(allow)) {
    throw new ConfigError('compat.allow: not a list of approvals', 'Set compat.allow to an array of approvals.');
  }
  const problems = allow.flatMap((entry: unknown, index) =>
    approvalProblems(entry).map((problem) => `compat.allow[${index}]: ${problem}`),
  );
  if (problems.length > 0) {
    throw new ConfigError(
      problems.join('\n'),
      'An approval names one symbol (no wildcard) and one category, and gives a reason. See docs/core/compatibility-policy.md.',
    );
  }
  return allow as CompatApproval[];
}

/**
 * The reasons why one entry of `compat.allow` is not a valid approval.
 *
 * `validateApproval` gives the reasons of the docs: a wildcard symbol, no
 * reason, no symbol, no category. It reads the three keys as strings, so
 * their type is checked first.
 *
 * The other reasons are about the keys that make an approval narrow:
 * `approved`, `appliesTo` and `match`. The matcher reads a key only with its
 * name and its type. It does not read `appliesto`, it does not read the keys
 * of `match: { paramter: 'id' }`, and it reads `match: { parameter: false }`
 * and `approved: 'false'` as absent. Each such approval matches more changes
 * than the config says, so each is a problem here. A value that makes an
 * approval match no change (a category that no change has) is no problem:
 * the change then fails the run.
 */
function approvalProblems(entry: unknown): string[] {
  if (!isRecord(entry)) return ['Approval must be an object'];
  const problems = [
    ...unknownKeys(entry, APPROVAL_KEYS).map((key) => `Approval has the unknown key "${key}"`),
    ...['symbol', 'category', 'reason']
      .filter((key) => entry[key] !== undefined && typeof entry[key] !== 'string')
      .map((key) => `Approval "${key}" must be a string`),
  ];
  const { approved, appliesTo, match } = entry;
  if (approved !== undefined && typeof approved !== 'boolean') {
    problems.push('Approval "approved" must be true or false');
  }
  const isLanguageList = Array.isArray(appliesTo) && appliesTo.every((language) => typeof language === 'string');
  if (appliesTo !== undefined && appliesTo !== 'all-impacted-languages' && !isLanguageList) {
    problems.push('Approval "appliesTo" must be a list of languages or "all-impacted-languages"');
  }
  if (match !== undefined && !isRecord(match)) {
    problems.push('Approval "match" must be an object');
  } else if (match !== undefined) {
    problems.push(...unknownKeys(match, MATCH_KEYS).map((key) => `Approval "match" has the unknown key "${key}"`));
    for (const key of Object.keys(MATCH_KEYS)) {
      const value = match[key];
      if (value !== undefined && (typeof value !== 'string' || value === '')) {
        problems.push(`Approval "match.${key}" must be a string that is not empty`);
      }
    }
  }
  if (problems.length > 0) return problems;
  return validateApproval({
    ...entry,
    symbol: entry.symbol ?? '',
    category: entry.category ?? '',
    reason: entry.reason ?? '',
  } as unknown as CompatApproval).errors;
}

/**
 * Apply a fail policy to the classified changes of a run.
 *
 * A change fails the command when its severity is at the fail level of the
 * policy and no approval matches it. With the level `none`, no change fails
 * the command. An approval applies to the `language` of the run (see
 * `CompatApproval.appliesTo`). An approval with a list of languages does not
 * apply to a run without a known language.
 *
 * This is the one function that decides: `verify` and `compat-diff` set
 * their exit code from `failing`, and the retry of `verify` stops when
 * `failing` is empty.
 */
export function applyCompatFailPolicy(
  changes: readonly ClassifiedChange[],
  policy: CompatFailPolicy,
  language: string | undefined,
): CompatVerdict {
  const approvals = [...policy.allow];
  const unapproved = new Set(unapprovedChanges([...changes], approvals, language as LanguageId));
  return {
    failing: changes.filter(
      (change) => unapproved.has(change) && severityMeetsThreshold(change.severity, policy.failOn),
    ),
    approved: changes.filter((change) => !unapproved.has(change)),
  };
}
