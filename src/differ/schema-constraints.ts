import type { Constraints, ConstraintSchema, PropertyEvaluation } from '../ir/types.js';
import { schemaShape } from '../utils/schema-shape.js';

/** Keywords whose effects on a reader and a writer are judged separately (#942). */
export const SCHEMA_CONSTRAINTS = [
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedPropertiesScope',
  'contains',
  'unevaluatedItems',
  'unevaluatedItemsScope',
  'minContains',
  'maxContains',
  'contentEncoding',
  'contentMediaType',
  'allOf',
] as const satisfies readonly (keyof Constraints)[];

/** The shape of the subschema, or a map with the property names preserved verbatim. */
export function renderSchema(keyword: keyof Constraints, value: unknown): string {
  if (keyword === 'allOf') return JSON.stringify((value as Constraints[]).map(schemaShape));
  if (keyword === 'dependentSchemas') {
    const map = value as Record<string, ConstraintSchema>;
    return JSON.stringify(
      Object.fromEntries(
        Object.keys(map)
          .sort()
          .map((key) => [key, schemaShape(map[key])]),
      ),
    );
  }
  return JSON.stringify(schemaShape(value));
}

/** A missing assertion, `true` and the empty schema all accept every instance. */
function rule(value: ConstraintSchema | undefined): string {
  const shape = JSON.stringify(schemaShape(value ?? true));
  return shape === '{}' ? 'true' : shape;
}

/**
 * A new restriction can reject a value. Where neither schema is a boolean
 * and the shapes differ we cannot prove inclusion, so judge both directions
 * conservatively. Negation reverses which schema must include the other.
 */
function narrower(before: string, after: string): boolean {
  return before !== after && before !== 'false' && after !== 'true';
}

function conditionalTightened(before: Constraints, after: Constraints): boolean {
  // Neither branch applies without an `if`. A boolean condition selects
  // exactly one branch, even if the other branch is also written.
  const branches = (limits: Constraints) => {
    const condition = limits.if === undefined ? undefined : rule(limits.if);
    return {
      condition,
      matched: condition && condition !== 'false' ? rule(limits.then) : 'true',
      unmatched: condition && condition !== 'true' ? rule(limits.else) : 'true',
    };
  };
  const a = branches(before);
  const b = branches(after);
  if (a.condition !== b.condition) return b.matched !== 'true' || b.unmatched !== 'true';
  return narrower(a.matched, b.matched) || narrower(a.unmatched, b.unmatched);
}

function containsTightened(before: Constraints, after: Constraints): boolean {
  if (after.contains === undefined) return false;
  const min = after.minContains ?? 1;
  const max = after.maxContains ?? Infinity;
  if (min === 0 && (max === Infinity || after.contains === false)) return false;
  if (before.contains === undefined) return true;
  const oldMin = before.minContains ?? 1;
  const oldMax = before.maxContains ?? Infinity;
  // No array satisfied a positive minimum on false or crossed bounds.
  if ((before.contains === false && oldMin > 0) || oldMin > oldMax) return false;
  if (after.contains === false) return min > 0;
  const previous = rule(before.contains);
  const next = rule(after.contains);
  // Every old match counts toward a new true matcher. Conversely an old
  // maximum on true caps the whole array, so also caps any new matcher.
  // With unrelated matchers neither bound carries over.
  const least = previous === next || next === 'true' ? oldMin : 0;
  const most = previous === next || previous === 'true' ? oldMax : Infinity;
  return min > least || max < most;
}

function unevaluatedItemsTightened(before: Constraints, after: Constraints): boolean {
  const prior = before.unevaluatedItemsScope;
  const scope = after.unevaluatedItemsScope;
  const next = [after.unevaluatedItems, ...(scope?.contains ?? [])].map(rule);
  if (next.includes('true')) return false;
  if ((prior?.prefixLength ?? 0) > (scope?.prefixLength ?? 0)) return true;
  // Each old exemption must still match either a new contains or the
  // fallback itself. Which items match is independent of their count.
  return [before.unevaluatedItems, ...(prior?.contains ?? [])].some((schema) =>
    next.every((candidate) => narrower(rule(schema), candidate)),
  );
}

/** A name previously evaluated by a sibling can now be subject to the
 * rule, even when the rule itself did not change. */
function unevaluatedTightened(before: Constraints, after: Constraints): boolean {
  const next = rule(after.unevaluatedProperties);
  const scope = after.unevaluatedPropertiesScope;
  if (next === 'true' || scope === true) return false;
  return (
    narrower(rule(before.unevaluatedProperties), next) || losesEvaluation(before.unevaluatedPropertiesScope, scope)
  );
}

function losesEvaluation(prior?: PropertyEvaluation, scope?: PropertyEvaluation): boolean {
  if (scope === true || !prior) return false;
  if (prior === true) return true;
  return (
    (prior.names ?? []).some((key) => !scope?.names?.includes(key)) ||
    (prior.patterns ?? []).some((key) => !scope?.patterns?.includes(key)) ||
    Object.entries(prior.conditional ?? {}).some(([key, group]) =>
      group.some((branch) => !scope?.conditional?.[key]?.some((candidate) => !losesEvaluation(branch, candidate))),
    ) ||
    (prior.alternatives ?? []).some((group, i) =>
      group.some((branch, j) => losesEvaluation(branch, scope?.alternatives?.[i]?.[j])),
    )
  );
}

/** Each new rule must be covered by a prior one. Compare the rules for
 * each keyword independently, regardless of which allOf member held it. */
export function schemaConstraintsTightened(before: Constraints = {}, after: Constraints = {}): boolean {
  const prior = [before, ...(before.allOf ?? [])];
  return [after, ...(after.allOf ?? [])].some((rule) => uncoveredRule(prior, rule));
}

function uncoveredRule(prior: Constraints[], after: Constraints): boolean {
  for (const key of ['contentEncoding', 'contentMediaType'] as const) {
    if (after[key] !== undefined && prior.every((old) => old[key] !== after[key])) return true;
  }
  if (after.not !== undefined && prior.every((old) => narrower(rule(after.not), rule(old.not ?? false)))) return true;
  if (after.if !== undefined && prior.every((old) => conditionalTightened(old, after))) return true;
  if (after.contains !== undefined && prior.every((old) => containsTightened(old, after))) return true;
  if (
    after.propertyNames !== undefined &&
    prior.every((old) => narrower(rule(old.propertyNames), rule(after.propertyNames)))
  )
    return true;
  if (after.unevaluatedItems !== undefined && prior.every((old) => unevaluatedItemsTightened(old, after))) return true;
  if (after.unevaluatedProperties !== undefined && prior.every((old) => unevaluatedTightened(old, after))) return true;
  for (const [property, schema] of Object.entries(after.dependentSchemas ?? {})) {
    if (
      prior.every(({ dependentSchemas }) => {
        const was =
          dependentSchemas && Object.hasOwn(dependentSchemas, property) ? dependentSchemas[property] : undefined;
        return narrower(rule(was), rule(schema));
      })
    )
      return true;
  }
  return false;
}
