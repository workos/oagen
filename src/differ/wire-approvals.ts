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
const allowed = new Set<string>([...fields, ...selectors]);

function rule(value: unknown): value is WireApprovalRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.has(key))) return false;
  const entry = value as Record<string, unknown>;
  return [...fields, ...selectors.filter((key) => Object.hasOwn(entry, key))].every((key) => {
    const text = entry[key];
    if (!Object.hasOwn(entry, key) || typeof text !== 'string' || !text.trim()) return false;
    return key !== 'pointer' || (text.startsWith('/') && !/~(?![01])/.test(text));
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
  operationIds?: ReadonlyMap<string, string>,
) {
  const matched = new Map<number, { index: number; reason: string }>();
  const invalid: string[] = [];
  const unmatched: number[] = [];
  const errors: string[] = [];
  if (rules !== undefined && !Array.isArray(rules)) {
    invalid.push('diff.wireAllow must be an array.');
  } else if (Array.isArray(rules)) {
    for (const [index, entry] of rules.entries()) {
      const label = `diff.wireAllow[${index}]`;
      if (!rule(entry)) {
        invalid.push(
          `${label} requires operation, kind, pointer and reason. Only status, parameter and header are optional. Use nonempty strings and a JSON Pointer.`,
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
    approvals: rules === undefined ? null : { invalid, unmatched },
    approvedBreaking: matched.size,
    unapprovedBreaking,
    failed: unapprovedBreaking > 0 || errors.length > 0,
    errors,
  };
}
