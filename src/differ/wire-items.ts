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

// Only inspect declarations at this array level. The sub-schemas in
// prefixItems, items and contains describe values one level deeper.
function uncovered({ source, selected }: Scope, lookup: (ref: string) => unknown) {
  if (source.unevaluatedItems === true) return;
  let start = 0;
  const matches = new Set<unknown>();
  const queue: unknown[] = [source];
  const seen = new Set<unknown>();
  for (const value of queue) {
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const schema = value as WireObject;
    if (schema.items !== undefined || (schema !== source && schema.unevaluatedItems !== undefined)) return;
    if (Array.isArray(schema.prefixItems)) start = Math.max(start, schema.prefixItems.length);
    if (schema.contains === true) return;
    if (schema.contains !== undefined && schema.contains !== false) matches.add(schema.contains);
    if (typeof schema.$ref === 'string') queue.push(lookup(schema.$ref));
    if (Array.isArray(schema.allOf)) queue.push(...schema.allOf);
    for (const group of [schema.oneOf, schema.anyOf]) {
      if (selected?.has(group)) queue.push(selected.get(group));
    }
    if (schema.if === true || (schema.if && typeof schema.if === 'object' && !Object.keys(schema.if).length))
      queue.push(schema.then);
    if (schema.if === false) queue.push(schema.else);
  }
  // contains evaluates precisely the positions whose values match it.
  if (source.unevaluatedItems !== false) matches.add(source.unevaluatedItems);
  const alternatives = [...matches];
  return { start, rule: alternatives.length > 1 ? { anyOf: alternatives } : (alternatives[0] ?? false) };
}

function evaluatedItems(schema: Scoped, lookup: (ref: string) => unknown, pair: (a: unknown, b: unknown) => unknown) {
  const declared: unknown[] = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
  let tail = schema.items;
  const rules = schema[scopes];
  if (!rules) return { prefix: declared, tail };
  const prefix = [...declared];
  for (const scope of rules) {
    const coverage = uncovered(scope, lookup);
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
  lookup: (ref: string) => unknown,
  pair: (a: unknown, b: unknown) => unknown,
  read: (value: unknown) => unknown,
) {
  const { prefix, tail } = evaluatedItems(schema, lookup, pair);
  // An impossible position closes the tuple just like maxItems. No
  // element can occur after the first position the sender cannot fill.
  let capacity = typeof schema.maxItems === 'number' ? schema.maxItems : Infinity;
  for (let i = 0; i < prefix.length && i < capacity; i++) {
    if (read(prefix[i]) === false) capacity = i;
  }
  if (capacity > prefix.length && read(tail) === false) capacity = prefix.length;
  return { prefix, tail, capacity };
}
