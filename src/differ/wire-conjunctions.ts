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

/** Each independent union must be satisfied. Keep the same non-union
 * assertions on every group without building a Cartesian product. */
export function unionConjuncts(schema: WireObject & { [unions]?: WireObject[] }): WireObject[] | undefined {
  const rules = unionRules(schema);
  if (rules.length < 2) return;
  const { [unions]: _groups, oneOf: _one, anyOf: _any, discriminator: _dispatch, ...shared } = schema;
  return rules.map((rule) => ({ ...shared, ...rule }));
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
