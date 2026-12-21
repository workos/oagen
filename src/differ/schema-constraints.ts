import type { Constraints, ConstraintSchema } from '../ir/types.js';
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
  'contains',
  'minContains',
  'maxContains',
  'contentEncoding',
  'contentMediaType',
] as const satisfies readonly (keyof Constraints)[];

/** The shape of the subschema, or a map with the property names preserved verbatim. */
export function renderSchema(keyword: keyof Constraints, value: unknown): string {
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
  if (rule(before.contains) !== rule(after.contains)) return true;
  return min > (before.minContains ?? 1) || max < (before.maxContains ?? Infinity);
}

/** True if a value accepted before could fail a new subschema, match count or content declaration. */
export function schemaConstraintsTightened(before: Constraints = {}, after: Constraints = {}): boolean {
  if (after.contentEncoding !== undefined && before.contentEncoding !== after.contentEncoding) return true;
  if (after.contentMediaType !== undefined && before.contentMediaType !== after.contentMediaType) return true;
  if (after.not !== undefined && narrower(rule(after.not), rule(before.not ?? false))) return true;
  if (after.if !== undefined && conditionalTightened(before, after)) return true;
  if (containsTightened(before, after)) return true;
  for (const key of ['propertyNames', 'unevaluatedProperties'] as const) {
    if (after[key] !== undefined && narrower(rule(before[key]), rule(after[key]))) return true;
  }
  for (const [property, schema] of Object.entries(after.dependentSchemas ?? {})) {
    const old = before.dependentSchemas;
    const was = old && Object.hasOwn(old, property) ? old[property] : undefined;
    if (narrower(rule(was), rule(schema))) return true;
  }
  return false;
}
