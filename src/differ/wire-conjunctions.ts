import { isDeepStrictEqual as equal } from 'node:util';
import { readsBranches, type References } from './wire-items.js';
import type { WireObject } from './wire-schema.js';

const unions = Symbol('conjoined unions');
const multiples = Symbol('conjoined multiples');

function divisors(schema: WireObject & { [multiples]?: number[] }) {
  return schema[multiples] ?? (typeof schema.multipleOf === 'number' ? [schema.multipleOf] : []);
}

// Multiple integer assertions together require their least common
// multiple. Keep separate assertions when that cannot be represented.
function combineDivisors(limits: number[]): number[] {
  if (limits.length < 2 || !limits.every((n) => Number.isSafeInteger(n) && n > 0)) return limits;
  let multiple = 1;
  for (const n of limits) {
    let a = multiple;
    let b = n;
    while (b) [a, b] = [b, a % b];
    multiple = (multiple / a) * n;
    if (!Number.isSafeInteger(multiple)) return limits;
  }
  return [multiple];
}

/** Fold an exact integer multiple test into a finite list of values.
 * Leave fractional assertions for the normal comparison. */
export function filterMultiples(schema: WireObject & { [multiples]?: number[] }, values: unknown[]) {
  const limits = divisors(schema);
  if (
    !limits.length ||
    !limits.every(Number.isSafeInteger) ||
    values.some((v) => typeof v === 'number' && !Number.isSafeInteger(v))
  )
    return values;
  delete schema.multipleOf;
  delete schema[multiples];
  return values.filter((value) => typeof value !== 'number' || limits.every((n) => value % n === 0));
}

export function retainsMultiples(sent: WireObject, read: WireObject): boolean {
  const required = divisors(read);
  if (required.length === 0) return true;
  const offered = divisors(sent);
  return required.every((n) =>
    offered.some((v) => v === n || (Number.isSafeInteger(v) && Number.isSafeInteger(n) && v % n === 0)),
  );
}

function unionRules(schema: WireObject & { [unions]?: WireObject[] }): WireObject[] {
  if (schema[unions]) return schema[unions];
  const rules: WireObject[] = [];
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[key]))
      rules.push({
        [key]: schema[key],
        ...(schema.discriminator !== undefined && { discriminator: schema.discriminator }),
      });
  }
  return rules;
}

type Conjunction = WireObject & { [unions]?: WireObject[] };

function split(schema: Conjunction, rules: WireObject[]): WireObject[] {
  const { [unions]: _groups, oneOf: _one, anyOf: _any, discriminator: _dispatch, ...shared } = schema;
  return rules.map((rule) => ({ ...shared, ...rule }));
}

/** Each independent union must be satisfied. Keep the same non-union
 * assertions on every group without building a Cartesian product. */
export function unionConjuncts(schema: Conjunction): WireObject[] | undefined {
  const rules = unionRules(schema);
  if (rules.length < 2) return;
  return split(schema, rules);
}

// An `unevaluatedItems` rule reads the branch that each union selects, so
// the unions beside it are not independent. The comparison for such a rule
// opens the unions one inside the other, and visits each combination of
// branches. The count of combinations is the product of the member counts.
const MAX_COMBINATIONS = 64;

function members(rule: WireObject): unknown[] {
  return (rule.oneOf ?? rule.anyOf) as unknown[];
}

function combinable(rules: WireObject[]): boolean {
  let count = 1;
  for (const rule of rules) {
    // A union with no member opens no branch. It must not hide the other counts.
    count *= Math.max(members(rule).length, 1);
    if (count > MAX_COMBINATIONS) return false;
  }
  return true;
}

// Choose the union that a schema opens first. The two schemas open the
// same union where they can, so its members meet in one comparison. A
// union that the two schemas have goes before a union of one schema, and
// a `oneOf` goes before an `anyOf`.
function firstUnion(rules: WireObject[], others: WireObject[], lead?: WireObject): WireObject | undefined {
  const twin = (rule: WireObject, list: WireObject[]) =>
    list.find((other) => !rule.oneOf === !other.oneOf && equal(members(rule), members(other)));
  const rank = (rule: WireObject) => (twin(rule, others) ? 0 : 2) + (rule.oneOf ? 0 : 1);
  const best = () => rules.reduce((first, rule) => (rank(rule) < rank(first) ? rule : first));
  if (!rules.length) return;
  return (lead && twin(lead, rules)) ?? best();
}

// Give one group that opens the first union. The other unions stay in an
// `allOf`, and thus go into each branch. The branch then opens the next one.
function nest(schema: Conjunction, rules: WireObject[], first?: WireObject): WireObject[] | undefined {
  if (rules.length < 2 || !first) return;
  const { [unions]: _groups, oneOf: _one, anyOf: _any, discriminator: _dispatch, ...shared } = schema;
  return [{ ...shared, ...first, allOf: rules.filter((rule) => rule !== first) }];
}

/** Give the groups of the two schemas of one comparison where an
 * `unevaluatedItems` rule of one of them reads a branch of its unions.
 * Give nothing where the unions of the two schemas are independent.
 *
 * Give `false` where such a rule reads a union and a schema has too many
 * combinations. One group for each union is not a sound stand-in for the
 * sender there, so the caller must not use the two comparisons together. */
export function nestedUnions(
  a: Conjunction,
  referencesA: References,
  b: Conjunction,
  referencesB: References,
): [WireObject[] | undefined, WireObject[] | undefined] | false | undefined {
  const left = unionRules(a);
  const right = unionRules(b);
  const reads = (schema: Conjunction, rules: WireObject[], references: References) =>
    rules.length > 1 && readsBranches(schema, rules.map(members), references);
  if (!reads(a, left, referencesA) && !reads(b, right, referencesB)) return;
  if (!combinable(left) || !combinable(right)) return false;
  const lead = firstUnion(right, left);
  return [nest(a, left, firstUnion(left, right, lead)), nest(b, right, lead)];
}

export function retainConjunctions(
  a: WireObject,
  b: WireObject,
  combined: WireObject,
  pair: (x: unknown, y: unknown) => unknown,
) {
  const rules = [...unionRules(a), ...unionRules(b)];
  if (rules.length > 1) Object.assign(combined, { [unions]: rules });
  const limits = [...new Set([...divisors(a), ...divisors(b)])];
  if (limits.length > 1) Object.assign(combined, { [multiples]: combineDivisors(limits) });

  // items starts after each member's own prefix, even if another
  // conjunct declared more positions.
  const left = Array.isArray(a.prefixItems) ? a.prefixItems : [];
  const right = Array.isArray(b.prefixItems) ? b.prefixItems : [];
  const length = Math.max(left.length, right.length);
  if (length) {
    combined.prefixItems = Array.from({ length }, (_, i) => {
      const x = left[i] ?? a.items;
      const y = right[i] ?? b.items;
      return x === undefined ? y : y === undefined ? x : pair(x, y);
    });
  }
}
