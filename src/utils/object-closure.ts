import type { Constraints } from '../ir/types.js';

function keys(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : [];
}

/**
 * An additionalProperties prohibition closes only the names left over
 * after this same declaration's properties and patterns. In particular,
 * neither an allOf sibling nor a referenced base can add exemptions.
 */
export function localClosure(schema: Record<string, unknown>): Constraints {
  const names = keys(schema.properties);
  const patterns = keys(schema.patternProperties);
  const scope = { ...(names.length && { names }), ...(patterns.length && { patterns }) };
  return {
    unevaluatedProperties: false,
    ...((names.length || patterns.length) && { unevaluatedPropertiesScope: scope }),
  };
}
