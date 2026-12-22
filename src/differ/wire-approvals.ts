interface SiteSelectors {
  status?: string;
  parameter?: string;
  header?: string;
}

/** A deliberate exception for one change at one HTTP operation. */
export interface WireApprovalRule extends SiteSelectors {
  operation: string;
  kind: string;
  /** The new JSON Pointer, or the old one for a removal. */
  pointer: string;
  /** Disambiguate declarations moved to one new pointer. Null matches an addition. */
  oldPointer?: string | null;
  reason: string;
}

interface LocatedChange extends SiteSelectors {
  operation?: string;
  kind: string;
  classification: string;
  oldPointer?: string;
  newPointer?: string;
}

const fields = ['operation', 'kind', 'pointer', 'reason'] as const;

const selectors = ['status', 'parameter', 'header'] as const;
const optional = [...selectors, 'oldPointer'] as const;
const allowed = new Set<string>([...fields, ...optional]);

function rule(value: unknown): value is WireApprovalRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.has(key))) return false;
  const entry = value as Record<string, unknown>;
  return [...fields, ...optional.filter((key) => Object.hasOwn(entry, key))].every((key) => {
    const text = entry[key];
    if (key === 'oldPointer' && text === null) return true;
    if (!Object.hasOwn(entry, key) || typeof text !== 'string' || !text.trim()) return false;
    return (key !== 'pointer' && key !== 'oldPointer') || (text.startsWith('/') && !/~(?![01])/.test(text));
  });
}

/**
 * An approval has to identify exactly one break. A shared component can
 * appear at multiple sites in one operation. In that case fail closed
 * instead of silently accepting every use of the same declaration.
 */
export function reviewWireChanges<T extends LocatedChange>(
  changes: readonly T[],
  rules: unknown,
  options: { operationIds?: ReadonlyMap<string, string>; path?: string; configErrors?: readonly string[] } = {},
) {
  const matched = new Map<number, { index: number; reason: string }>();
  const { operationIds, path = 'diff.wireAllow', configErrors = [] } = options;
  const invalid = [...configErrors];
  const unmatched: number[] = [];
  const errors: string[] = [];
  if (rules !== undefined && !Array.isArray(rules)) {
    invalid.push(`${path} must be an array.`);
  } else if (Array.isArray(rules)) {
    for (const [index, entry] of rules.entries()) {
      const label = `${path}[${index}]`;
      if (!rule(entry)) {
        invalid.push(
          `${label} requires operation, kind, pointer and reason. Optional keys are status, parameter, header and oldPointer. Use nonempty strings and valid JSON Pointers, or null for an absent oldPointer.`,
        );
        continue;
      }
      const matches: number[] = [];
      for (const [i, change] of changes.entries()) {
        if (
          change.classification === 'breaking' &&
          change.operation !== undefined &&
          (change.operation === entry.operation || operationIds?.get(change.operation) === entry.operation) &&
          selectors.every((key) => !Object.hasOwn(entry, key) || change[key] === entry[key]) &&
          (!Object.hasOwn(entry, 'oldPointer') || (change.oldPointer ?? null) === entry.oldPointer) &&
          change.kind === entry.kind &&
          (change.newPointer ?? change.oldPointer) === entry.pointer
        )
          matches.push(i);
      }
      if (matches.length === 0) {
        unmatched.push(index);
        errors.push(`${label} matches no breaking change.`);
      } else if (matches.length > 1) {
        invalid.push(`${label} matches more than one break. The pointer must identify one change.`);
      } else if (matched.has(matches[0])) {
        invalid.push(`${label} duplicates an earlier approval.`);
      } else {
        matched.set(matches[0], { index, reason: entry.reason });
      }
    }
  }
  errors.push(...invalid);
  const unapprovedBreaking = changes.filter(
    (change, i) => change.classification === 'breaking' && !matched.has(i),
  ).length;
  return {
    changes: changes.map((change, i) => ({ ...change, approval: matched.get(i) ?? null })),
    approvals: rules === undefined && !invalid.length ? null : { invalid, unmatched },
    approvedBreaking: matched.size,
    unapprovedBreaking,
    failed: unapprovedBreaking > 0 || errors.length > 0,
    errors,
  };
}
