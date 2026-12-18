import { diffSpecs } from '../../src/differ/diff.js';
import type { Change } from '../../src/differ/types.js';
import type { ApiSpec } from '../../src/ir/types.js';

/**
 * The subtrees of the IR that hold values a document wrote, not IR nodes:
 * a `description` key in one of them is data. `auth` and `servers` hold
 * nodes whose text `oagen diff` does not compare, and are left as they
 * are too.
 */
const DATA_KEYS: ReadonlySet<string> = new Set([
  'extensions',
  'example',
  'examples',
  'default',
  'externalDocs',
  'auth',
  'servers',
  'sdk',
]);

function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'description' || key === 'summary') continue;
    out[key] = DATA_KEYS.has(key) ? entry : strip(entry);
  }
  return out;
}

/**
 * A copy of `spec` with the text that `oagen diff` compares taken out:
 * the `summary` and the `description` of each service, operation,
 * parameter, response header, model, field, enum, enum value, webhook and
 * callback. The diff of two such copies is what the two documents differ
 * in, text aside.
 */
export function withoutText(spec: ApiSpec): ApiSpec {
  return strip(spec) as ApiSpec;
}

/**
 * What `oagen diff` reports between two specs with their text put aside.
 * A test that reads two spellings of one contract compares them through
 * this: the spellings can put a description on different nodes, or one can
 * carry a description that the other does not, and each such difference is
 * an additive text change that the test makes no claim about.
 */
export function contractChanges(oldSpec: ApiSpec, newSpec: ApiSpec): Change[] {
  return diffSpecs(withoutText(oldSpec), withoutText(newSpec)).changes;
}

/**
 * The exit code `oagen diff` gives for two specs that have one contract
 * (`contractChanges` is empty): `1` when their text differs, which is then
 * all that the report holds, and `0` when it does not. Never `2`: a text
 * change is additive.
 */
export function textOnlyExit(oldSpec: ApiSpec, newSpec: ApiSpec): 0 | 1 {
  return diffSpecs(oldSpec, newSpec).changes.length > 0 ? 1 : 0;
}
