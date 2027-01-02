import type { WireObject } from './wire-schema.js';

const scopes = Symbol('scoped unevaluatedItems');
interface Scope {
  source: WireObject;
  selected?: Map<unknown, unknown>;
}
type Scoped = WireObject & { [scopes]?: Scope[] };

// A rule can see evaluations in its children, but never in a sibling.
// Save the original declaration before combining tuples across allOf.
export function scopeItems(schema: Scoped, source: WireObject): Scoped {
  if (schema.unevaluatedItems === undefined || schema[scopes]) return schema;
  return { ...schema, [scopes]: [{ source }] };
}

export function retainItemScopes(a: Scoped, b: Scoped, combined: Scoped) {
  if (a[scopes] && b[scopes]) combined[scopes] = [...new Set([...a[scopes], ...b[scopes]])];
}

export function selectItems(schema: Scoped, members: unknown[], member: unknown): Scoped {
  const rules = schema[scopes];
  if (!rules) return schema;
  return {
    ...schema,
    [scopes]: rules.map(({ source, selected }) => ({ source, selected: new Map(selected).set(members, member) })),
  };
}

/** How a document reads a reference: its target, and whether a keyword
 * beside `$ref` counts (OpenAPI 3.1) or not (OpenAPI 3.0). */
export interface References {
  lookup: (ref: string) => unknown;
  siblings: boolean;
}

// List the declarations at one array level, from `root`: the schema, each
// `allOf` member, the target of a `$ref`, the branch of a constant `if`,
// and the members that `open` gives for a union. The sub-schemas in
// prefixItems, items and contains describe values one level deeper.
function level(root: unknown, { lookup, siblings }: References, open: (group: unknown) => unknown[]): WireObject[] {
  const found: WireObject[] = [];
  const queue: unknown[] = [root];
  const seen = new Set<unknown>();
  for (const value of queue) {
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const schema = value as WireObject;
    if (typeof schema.$ref === 'string') {
      const target = lookup(schema.$ref);
      queue.push(target);
      // OpenAPI 3.0 ignores each keyword beside a reference, as `resolve` does.
      if (!siblings && target !== undefined) continue;
    }
    found.push(schema);
    if (Array.isArray(schema.allOf)) queue.push(...schema.allOf);
    for (const group of [schema.oneOf, schema.anyOf]) queue.push(...open(group));
    if (schema.if === true || (schema.if && typeof schema.if === 'object' && !Object.keys(schema.if).length))
      queue.push(schema.then);
    if (schema.if === false) queue.push(schema.else);
  }
  return found;
}

// List the declarations that a rule can read: those of its own schema,
// with the selected branch of each union.
function declared({ source, selected }: Scope, references: References): WireObject[] {
  return level(source, references, (group) => (selected?.has(group) ? [selected.get(group)] : []));
}

// Give the positions that the rule of `source` still checks, from the
// declarations that the rule reads. Give nothing when no position is left.
function uncovered(source: WireObject, rules: WireObject[]) {
  if (source.unevaluatedItems === true) return;
  let start = 0;
  const matches = new Set<unknown>();
  for (const schema of rules) {
    if (schema.items !== undefined || (schema !== source && schema.unevaluatedItems !== undefined)) return;
    if (Array.isArray(schema.prefixItems)) start = Math.max(start, schema.prefixItems.length);
    if (schema.contains === true) return;
    if (schema.contains !== undefined && schema.contains !== false) matches.add(schema.contains);
  }
  // contains evaluates precisely the positions whose values match it.
  if (source.unevaluatedItems !== false) matches.add(source.unevaluatedItems);
  const alternatives = [...matches];
  return { start, rule: alternatives.length > 1 ? { anyOf: alternatives } : (alternatives[0] ?? false) };
}

/** Tell if a rule of this schema has a position left and reads one of
 * these member lists. The branch that such a union selects can evaluate
 * that position, so the rule must know the branch. */
export function readsBranches(schema: Scoped, unions: unknown[][], references: References): boolean {
  const listed = (group: unknown) => unions.some((union) => union === group);
  return !!schema[scopes]?.some((scope) => {
    const rules = declared(scope, references);
    return !!uncovered(scope.source, rules) && rules.some((rule) => listed(rule.oneOf) || listed(rule.anyOf));
  });
}

/** Tell if a rule of this schema has a position left and reads an `anyOf`
 * with two members that can evaluate different positions: a `contains` in
 * one member, and a `contains` or a `prefixItems` in another. One value
 * can pass the two members, and the rule then reads the two. The
 * comparison gives the rule one member of an `anyOf`, so it does not read
 * each value that such a schema sends. */
export function readsMixedMembers(schema: Scoped, references: References): boolean {
  const every = (group: unknown) => (Array.isArray(group) ? group : []);
  const mixed = (members: unknown[]) => {
    const rules = members.map((member) => level(member, references, every));
    // `contains: true` evaluates each position, and `contains: false` evaluates none.
    const matching = ({ contains }: WireObject) => contains !== undefined && typeof contains !== 'boolean';
    const matched = rules.filter((list) => list.some(matching));
    const counted = rules.filter((list) => list.some(({ prefixItems }) => Array.isArray(prefixItems)));
    return matched.length > 1 || (matched.length === 1 && counted.some((list) => list !== matched[0]));
  };
  return !!schema[scopes]?.some((scope) => {
    const rules = declared(scope, references);
    return !!uncovered(scope.source, rules) && rules.some((rule) => Array.isArray(rule.anyOf) && mixed(rule.anyOf));
  });
}

function evaluatedItems(schema: Scoped, references: References, pair: (a: unknown, b: unknown) => unknown) {
  const declaredPrefix: unknown[] = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
  let tail = schema.items;
  const rules = schema[scopes];
  if (!rules) return { prefix: declaredPrefix, tail };
  const prefix = [...declaredPrefix];
  for (const scope of rules) {
    const coverage = uncovered(scope.source, declared(scope, references));
    if (!coverage || coverage.rule === true) continue;
    const { start, rule } = coverage;
    // A selected conditional can evaluate positions beyond the
    // unconditional tuple. Do not apply the tail to those positions.
    while (prefix.length < start) prefix.push(tail ?? true);
    for (let i = start; i < prefix.length; i++) prefix[i] = pair(prefix[i], rule);
    tail = tail === undefined ? rule : pair(tail, rule);
  }
  return { prefix, tail };
}

export function arrayItems(
  schema: Scoped,
  references: References,
  pair: (a: unknown, b: unknown) => unknown,
  read: (value: unknown) => unknown,
) {
  const { prefix, tail } = evaluatedItems(schema, references, pair);
  // An impossible position closes the tuple just like maxItems. No
  // element can occur after the first position the sender cannot fill.
  let capacity = typeof schema.maxItems === 'number' ? schema.maxItems : Infinity;
  for (let i = 0; i < prefix.length && i < capacity; i++) {
    if (read(prefix[i]) === false) capacity = i;
  }
  if (capacity > prefix.length && read(tail) === false) capacity = prefix.length;
  return { prefix, tail, capacity };
}
