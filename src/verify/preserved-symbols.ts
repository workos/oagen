import type { ClassifiedChange } from '../compat/classify.js';
import type { CompatSnapshot } from '../compat/ir.js';
import type { ApiSurface } from '../compat/types.js';

/** The symbols of a surface, by name, for each kind of symbol. */
const symbolsByKind = (surface: ApiSurface): Record<string, unknown>[] => [
  surface.classes,
  surface.interfaces,
  surface.typeAliases,
  surface.enums,
];

/**
 * The count of the symbols of a surface: its classes, its interfaces, its
 * type aliases and its enums. A method, a field or an enum member is a
 * member of a symbol, and it is not a symbol of its own here.
 *
 * `verify` counts each set of baseline symbols with this function: the
 * whole baseline, the part of it that is in scope, and the part of the
 * scope that the SDK preserves. Thus the counts of its lines agree.
 */
export function symbolCount(surface: ApiSurface): number {
  return symbolsByKind(surface).reduce((sum, byName) => sum + Object.keys(byName).length, 0);
}

/** How many baseline symbols a compat check compares, and how many of them the SDK preserves. */
export interface PreservedSymbols {
  /** The count of the symbols of the baseline that the check compares (`symbolCount`). */
  compared: number;
  /** The count of the compared symbols that the SDK preserves. */
  preserved: number;
}

/**
 * Count the symbols of the compared baseline that the SDK preserves.
 *
 * The SDK preserves a symbol when no breaking change and no soft-risk change
 * names the symbol or one of its members. An additive change does not count:
 * a new field on `Pet` leaves `Pet` preserved. An approval of `compat.allow`
 * does not count either. It decides the exit code, and the SDK still has the
 * change.
 *
 * `compared` is the baseline that the check compares: the whole baseline, or
 * the part of it that the spec derives (`filterSurface`). `snapshots` are
 * the two snapshots of the check. They say which symbol holds a member: a
 * change names a member by its full name (`Pet.id`), and a symbol name can
 * hold a dot in some languages. A change names a symbol by its name only.
 * Thus two baseline symbols with one name (a class and an interface) are
 * preserved together or not at all.
 */
export function countPreservedSymbols(
  compared: ApiSurface,
  snapshots: { baseline: CompatSnapshot; candidate: CompatSnapshot },
  changes: readonly ClassifiedChange[],
): PreservedSymbols {
  const kinds = symbolsByKind(compared);
  const names = new Set(kinds.flatMap((byName) => Object.keys(byName)));

  // A member, by its full name, and the symbol that holds it. A change for a
  // required field that only the SDK has names a member of the candidate.
  // The baseline is read last, so its answer replaces the answer of the
  // candidate for a name that the two have.
  const holderOf = new Map<string, string>();
  for (const snapshot of [snapshots.candidate, snapshots.baseline]) {
    for (const symbol of snapshot.symbols) {
      if (symbol.ownerFqName !== undefined) holderOf.set(symbol.fqName, symbol.ownerFqName);
    }
  }

  const changed = new Set<string>();
  for (const change of changes) {
    if (change.severity === 'additive') continue;
    const name = names.has(change.symbol) ? change.symbol : holderOf.get(change.symbol);
    if (name !== undefined) changed.add(name);
  }

  const total = symbolCount(compared);
  const notPreserved = kinds.reduce(
    (sum, byName) => sum + Object.keys(byName).filter((name) => changed.has(name)).length,
    0,
  );
  return { compared: total, preserved: total - notPreserved };
}

/**
 * The share of the compared symbols that the SDK preserves, as a whole
 * percentage. It is 100 only when the SDK preserves each symbol, and 0 only
 * when it preserves none: 299 of 300 symbols give 99, not 100. With no
 * compared symbol it is 100, as before.
 */
export function preservationScore({ compared, preserved }: PreservedSymbols): number {
  if (compared === 0 || preserved === compared) return 100;
  if (preserved === 0) return 0;
  return Math.min(99, Math.max(1, Math.round((preserved / compared) * 100)));
}
