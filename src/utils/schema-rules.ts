import type { Constraints, ConstraintSchema, PropertyEvaluation } from '../ir/types.js';
import { NAMED_SCHEMA_MAPS, SCHEMA_KEYWORDS, SCHEMA_LIST_KEYWORDS, schemaShape } from './schema-shape.js';

type ObjectSchema = Record<string, unknown>;
function object(value: unknown): value is ObjectSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Detach a rule from its document. Follow a plain reference directly,
 * then bundle each reference inside the rule once in a local $defs map.
 * A work list keeps recursive types and deep chains flat. Visit schema
 * positions only, since a $ref inside a const or example is literal data.
 */
export function constraintSchema(
  value: unknown,
  lookup: (ref: string) => unknown,
  siblings: boolean,
): ConstraintSchema | undefined {
  const seen = new Set<string>();
  while (object(value) && typeof value.$ref === 'string' && !seen.has(value.$ref)) {
    const target = lookup(value.$ref);
    if (target === undefined) break;
    // A description beside the reference must not change the rule's shape.
    if (
      target !== false &&
      siblings &&
      Object.keys(value).length > 1 &&
      Object.keys(schemaShape(value) as ObjectSchema).length > 1
    )
      break;
    seen.add(value.$ref);
    value = target;
  }
  // The parser reads a number or string in a schema position as a boolean (#728).
  if (typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') return Boolean(value);
  if (!object(value)) return undefined;
  if (Object.keys(value).length === 0) return true;
  const root = structuredClone(value);
  const queue = [root];
  const visited = new WeakSet<ObjectSchema>();
  const names = new Map<string, string>();
  const definitions: ObjectSchema = object(root.$defs) ? { ...root.$defs } : {};
  let index = 0;
  for (const schema of queue) {
    if (visited.has(schema)) continue;
    visited.add(schema);
    if (typeof schema.$ref === 'string') {
      const ref = schema.$ref;
      let name = names.get(ref);
      if (!name) {
        const target = lookup(ref);
        if (target === undefined) continue;
        do name = 'rule' + index++;
        while (Object.hasOwn(definitions, name));
        names.set(ref, name);
        const copy = structuredClone(target);
        definitions[name] = copy;
        if (object(copy)) queue.push(copy);
      }
      if (!siblings) for (const key of Object.keys(schema)) delete schema[key];
      schema.$ref = '#/$defs/' + name;
    }
    for (const key of Object.keys(schema).sort()) {
      const nested = schema[key];
      if (SCHEMA_KEYWORDS.has(key) && object(nested)) queue.push(nested);
      else if (SCHEMA_LIST_KEYWORDS.has(key) && Array.isArray(nested)) queue.push(...nested.filter(object));
      else if (NAMED_SCHEMA_MAPS.has(key) && object(nested)) {
        for (const name of Object.keys(nested).sort()) {
          const child = nested[name];
          if (object(child)) queue.push(child);
        }
      }
    }
  }
  if (names.size) root.$defs = definitions;
  return root;
}

/**
 * The place of a schema for its `default` (workos/oagen#1066). A server
 * applies a `default` only for a value that is absent.
 * - `test`: the schema only tests a value, as `contains`, `propertyNames`,
 *   `not` and `if` do. No `default` in it or below it applies.
 * - `present`: the schema reads a value that is present: an item, a map
 *   value, an unevaluated value. Its own `default` does not apply.
 * - `open`: the value can be absent, as a named property or a tuple slot
 *   can. A `then`, an `else` and a `dependentSchemas` rule are `open` too,
 *   because they read the value of a parent that is not known here. The
 *   own `default` of the schema can apply.
 */
export type DefaultSite = 'test' | 'present' | 'open';

const SITE_RANK: Record<DefaultSite, number> = { test: 0, present: 1, open: 2 };
const TEST_KEYWORDS = new Set(['not', 'if', 'contains', 'propertyNames']);
const PRESENT_KEYWORDS = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'patternProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
]);
const OPEN_KEYWORDS = new Set(['properties', 'prefixItems', '$defs', 'definitions']);
/** A keyword whose subschema reads the same value as the schema that holds it. */
const IN_PLACE_KEYWORDS = new Set(['allOf', 'anyOf', 'oneOf', 'then', 'else', 'dependentSchemas']);
const LOCAL_DEFINITION = '#/$defs/';

/** The place of a schema, and if an `unevaluatedItems` rule can read its `contains`. */
interface DefaultPlace {
  at: DefaultSite;
  exempts: boolean;
}

/**
 * Give a copy of a detached rule (`constraintSchema`) without each
 * `default` that no server can apply. `site` is the place of the rule
 * itself. Each keyword gives the place of its subschema. A keyword that
 * reads the same value as its parent (`allOf`, `anyOf`, `oneOf`, `then`,
 * `else`, `dependentSchemas`) keeps the place of the parent. A definition
 * in the `$defs` map of the rule has the place of its references. When
 * the references have different places, the place that keeps the most
 * defaults wins. A rule that keeps no keyword is `true`. The function
 * does not change the rule that it reads.
 *
 * A `contains` beside an `unevaluatedItems` rule is not only a test. The
 * rule lets an item stay when the `contains` schema matches it, so the
 * differ reads that schema as the schema of items that are present. The
 * rule can be in the same schema or in a schema that reads the same
 * value. The parent of an `open` rule is not known and can hold the rule.
 */
export function withoutUnusedDefaults<T>(rule: T, site: DefaultSite): T | true {
  if (!object(rule)) return rule;
  const definitions = object(rule.$defs) ? rule.$defs : {};
  const places = new Map<string, DefaultPlace>();
  const pending: string[] = [];
  const use = (name: string, { at, exempts }: DefaultPlace) => {
    if (!Object.hasOwn(definitions, name)) return;
    const known = places.get(name);
    const next = known
      ? { at: SITE_RANK[known.at] >= SITE_RANK[at] ? known.at : at, exempts: known.exempts || exempts }
      : { at, exempts };
    if (known && known.at === next.at && known.exempts === next.exempts) return;
    places.set(name, next);
    pending.push(name);
  };
  const below = (keyword: string, at: DefaultSite): DefaultSite => {
    if (at === 'test' || TEST_KEYWORDS.has(keyword)) return 'test';
    if (PRESENT_KEYWORDS.has(keyword)) return 'present';
    return OPEN_KEYWORDS.has(keyword) ? 'open' : at;
  };
  function strip(schema: unknown, { at, exempts }: DefaultPlace, root = false): unknown {
    if (!object(schema)) return schema;
    const closes = schema.unevaluatedItems !== undefined && schema.unevaluatedItems !== true;
    const reads = at !== 'test' && (exempts || closes);
    const entries: [string, unknown][] = [];
    for (const [key, value] of Object.entries(schema)) {
      if (key === 'default' && at !== 'open') continue;
      if (key === '$defs' && root && object(value)) continue;
      if (key === '$ref' && typeof value === 'string' && value.startsWith(LOCAL_DEFINITION)) {
        // A pointer into a definition can stand at a place of each kind, so
        // that definition keeps each default.
        const [name, ...deeper] = value.slice(LOCAL_DEFINITION.length).split('/');
        use(name, deeper.length ? { at: 'open', exempts: true } : { at, exempts: reads });
      }
      const next: DefaultPlace = {
        at: key === 'contains' && reads ? 'present' : below(key, at),
        exempts: reads && IN_PLACE_KEYWORDS.has(key),
      };
      if (SCHEMA_KEYWORDS.has(key)) entries.push([key, strip(value, next)]);
      else if (SCHEMA_LIST_KEYWORDS.has(key) && Array.isArray(value))
        entries.push([key, value.map((member) => strip(member, next))]);
      else if (NAMED_SCHEMA_MAPS.has(key) && object(value))
        entries.push([
          key,
          Object.fromEntries(Object.entries(value).map(([name, member]) => [name, strip(member, next)])),
        ]);
      else entries.push([key, value]);
    }
    return Object.fromEntries(entries);
  }
  const result = strip(rule, { at: site, exempts: site === 'open' }, true) as ObjectSchema;
  // A rule with no keyword accepts each value, as `true` does (`constraintSchema`).
  if (!object(rule.$defs)) return Object.keys(result).length ? (result as T) : true;
  const stripped = new Map<string, unknown>();
  const settle = () => {
    for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
      stripped.set(name, strip(definitions[name], places.get(name)!));
    }
  };
  settle();
  // A definition with no reference applies to no value.
  for (const name of Object.keys(definitions)) if (!places.has(name)) use(name, { at: site, exempts: false });
  settle();
  // A reference with no keyword of the shape beside it is its target
  // (`constraintSchema`). Detach the rule again when the `default` was its
  // only such keyword, so `{ $ref, default }` and `{ $ref }` give the same copy.
  const target = (ref: unknown) =>
    typeof ref === 'string' && ref.startsWith(LOCAL_DEFINITION)
      ? stripped.get(ref.slice(LOCAL_DEFINITION.length))
      : undefined;
  if (
    Object.hasOwn(rule, 'default') &&
    !Object.hasOwn(result, 'default') &&
    target(result.$ref) !== undefined &&
    Object.keys(schemaShape(result) as ObjectSchema).length === 1
  ) {
    return constraintSchema(result, target, true) as T;
  }
  result.$defs = Object.fromEntries(Object.keys(definitions).map((name) => [name, stripped.get(name)]));
  return result as T;
}

/**
 * Collect what an unevaluatedProperties rule sees before allOf is
 * flattened. A parent sees evaluations inside successful children. A
 * child never sees the properties declared by its parent or siblings.
 * An explicit additionalProperties evaluates every remaining property,
 * as does a nested unevaluatedProperties on every accepted object.
 */
export function evaluatedProperties(
  schema: ObjectSchema,
  lookup: (ref: string) => unknown,
  siblings: boolean,
  options: { selected?: { members: unknown[]; member: unknown }; isNull?: (schema: unknown) => boolean } = {},
): Constraints['unevaluatedPropertiesScope'] {
  // Cache alternative roots separately. A recursive branch contributes
  // its own declarations once, without recursing through its back edge.
  const evaluated = new Map<unknown, PropertyEvaluation>();
  function collect(root: unknown): PropertyEvaluation {
    const known = evaluated.get(root);
    if (known) return known;
    evaluated.set(root, {});
    const result = walk(root);
    evaluated.set(root, result);
    return result;
  }
  function walk(root: unknown): PropertyEvaluation {
    const names = new Set<string>();
    const patterns = new Set<string>();
    const alternatives: PropertyEvaluation[][] = [];
    const conditional = new Map<string, PropertyEvaluation[]>();
    function record(trigger: string, value: unknown) {
      const scope = collect(value);
      if (scope !== true && !Object.keys(scope).length) return;
      const list = conditional.get(trigger) ?? [];
      if (!list.some((entry) => same(entry, scope))) list.push(scope);
      list.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      conditional.set(trigger, list);
    }
    const seen = new Set<unknown>();
    const queue: unknown[] = [root];
    // Every allOf member applies to the same object. A later member can
    // guarantee the trigger of an earlier dependency, including via $ref.
    const required = new Set<string>();
    const waiting = new Map<string, unknown[]>();
    function whenRequired(property: string, child: unknown) {
      if (required.has(property)) queue.push(child);
      else {
        const children = waiting.get(property) ?? [];
        children.push(child);
        waiting.set(property, children);
      }
    }
    for (const member of queue) {
      if (member === false) return true;
      if (!object(member) || seen.has(member)) continue;
      seen.add(member);
      if (typeof member.$ref === 'string') {
        queue.push(lookup(member.$ref));
        if (!siblings) continue;
      }
      // A non-object branch cannot leave properties for the rule.
      if (typeof member.type === 'string' && member.type !== 'object') return true;
      if (Array.isArray(member.type) && !member.type.includes('object')) return true;
      if (
        member.additionalProperties !== undefined ||
        (member !== schema && member.unevaluatedProperties !== undefined)
      )
        return true;
      if (object(member.properties)) for (const key of Object.keys(member.properties)) names.add(key);
      if (object(member.patternProperties)) for (const key of Object.keys(member.patternProperties)) patterns.add(key);
      if (Array.isArray(member.allOf)) queue.push(...member.allOf);
      // Only a successful conditional or a present dependency trigger
      // contributes annotations. Never let one trigger cover another.
      if (member.if === true || (object(member.if) && !Object.keys(member.if).length)) queue.push(member.then);
      else if (member.if === false) queue.push(member.else);
      else if (member.if !== undefined) {
        const condition = JSON.stringify(
          schemaShape(withoutUnusedDefaults(constraintSchema(member.if, lookup, siblings), 'test')),
        );
        record('if/' + condition, member.if);
        record('then/' + condition, member.then);
        record('else/' + condition, member.else);
      }
      if (Array.isArray(member.required)) {
        for (const key of member.required) {
          if (typeof key !== 'string' || required.has(key)) continue;
          required.add(key);
          for (const child of waiting.get(key) ?? []) queue.push(child);
          waiting.delete(key);
        }
      }
      if (object(member.dependentRequired)) {
        for (const [trigger, keys] of Object.entries(member.dependentRequired)) {
          if (Array.isArray(keys)) whenRequired(trigger, { required: keys });
        }
      }
      if (object(member.dependentSchemas)) {
        for (const [trigger, child] of Object.entries(member.dependentSchemas)) whenRequired(trigger, child);
      }
      for (const keyword of ['anyOf', 'oneOf']) {
        const children = member[keyword];
        if (!Array.isArray(children) || children.length === 0) continue;
        if (options.selected?.members === children) {
          queue.push(options.selected.member);
          continue;
        }
        // The SDK carries nullability outside the ordered variant list.
        const { isNull } = options;
        const variants = isNull ? children.filter((child) => !isNull(child)) : children;
        if (!variants.length) return true;
        if (variants.length === 1) queue.push(variants[0]);
        else {
          // In SDK mode no branch has been selected. Only a guarantee
          // shared by every alternative can exempt the entire union.
          const group = variants.map(collect);
          if (group.every((branch) => branch === true)) return true;
          if (group.some((branch) => branch === true || Object.keys(branch).length)) alternatives.push(group);
        }
      }
    }
    for (const [property, children] of waiting) {
      for (const child of children) {
        const scope = collect(child);
        if (scope === true || scope.names?.includes(property)) names.add(property);
        record('dependentSchemas/' + property, child);
      }
    }
    return {
      ...(names.size && { names: [...names].sort() }),
      ...(patterns.size && { patterns: [...patterns].sort() }),
      ...(alternatives.length && { alternatives }),
      ...(conditional.size && { conditional: Object.fromEntries(conditional) }),
    };
  }
  const result = collect(schema);
  return result === true || Object.keys(result).length ? result : undefined;
}

/**
 * Whether a length limit leaves no array position after the evaluated
 * ones (workos/oagen#1067). No item can stand at a position from
 * `maxItems` on. Thus an `unevaluatedItems` rule has no position to check
 * where the limit is at or below the count of leading positions that are
 * evaluated: `maxItems: 0`, or `maxItems: 1` after one prefix position.
 * The one reading of the limit for the parser, which decides whether the
 * rule stays, and for the SDK diff, which decides whether the rule of
 * one side rejects an array that the limit of the other side admits.
 */
export function leavesNoItemPosition(maxItems: number | undefined, evaluated = 0): boolean {
  return maxItems !== undefined && maxItems <= evaluated;
}

const GROUPS = [
  ['contains', 'minContains', 'maxContains'],
  ['unevaluatedItems', 'unevaluatedItemsScope'],
  ['if', 'then', 'else'],
  ['not'],
  ['propertyNames'],
  ['unevaluatedProperties', 'unevaluatedPropertiesScope'],
  ['contentEncoding'],
  ['contentMediaType'],
] as const;

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(schemaShape(a)) === JSON.stringify(schemaShape(b));
}

/**
 * Keep an assertion with its own siblings. A second matcher can require
 * different items and an if in one member cannot select another's then.
 * Keep independent assertions in allOf, including two rules triggered by
 * the same property. A repeated copy adds no new requirement.
 */
export function conjoinSchemaRules(a: Constraints, b: Constraints, out: Constraints): Constraints['allOf'] {
  const extra = [...(a.allOf ?? []), ...(b.allOf ?? [])];
  for (const keys of GROUPS) {
    const first = keys[0];
    if (a[first] === undefined && b[first] === undefined) continue;
    const source = a[first] === undefined ? b : a;
    for (const key of keys) {
      if (source[key] === undefined) delete out[key];
      else Object.assign(out, { [key]: source[key] });
    }
    if (a[first] !== undefined && b[first] !== undefined && keys.some((key) => !same(a[key], b[key]))) {
      extra.push(Object.fromEntries(keys.filter((key) => b[key] !== undefined).map((key) => [key, b[key]])));
    }
  }
  const previous = a.dependentSchemas;
  if (previous && b.dependentSchemas) {
    out.dependentSchemas = { ...b.dependentSchemas, ...previous };
    const repeated = Object.entries(b.dependentSchemas).filter(
      ([key, rule]) => Object.hasOwn(previous, key) && !same(previous[key], rule),
    );
    if (repeated.length) extra.push({ dependentSchemas: Object.fromEntries(repeated) });
  }
  if (!extra.length) return undefined;
  // Do not double the same list at each level of a diamond-shaped allOf.
  return [...new Map(extra.map((rule) => [JSON.stringify(schemaShape(rule)), rule])).values()];
}
