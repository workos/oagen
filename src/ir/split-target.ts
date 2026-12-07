/**
 * The name of `names` that the `targetVariant` of a `split` wrapper names.
 * The result is `undefined` when it names none.
 *
 * - A `targetVariant` that is one of the names is that name.
 * - A `targetVariant` that differs from exactly one of the names only in
 *   case is that name. A naming policy can keep an acronym (`MFATotpRequest`)
 *   where the IR name is `MfaTotpRequest`.
 * - When two or more names differ from it only in case, it names none: the
 *   function does not guess.
 *
 * Each reader of a `targetVariant` asks this function, so a name has one
 * meaning in each run: the check of the `split` wrappers
 * (`validateSplitTargets`), the narrow step of a public-client run
 * (`narrowHint`, `renameSplitTargets`) and the snippets
 * (`collectWrapperArgs`).
 *
 * The module imports nothing. `operation-hints.ts` and `public-client.ts`
 * read it, and `operation-hints.ts` reads `public-client.ts`.
 */
export function matchSplitTarget(targetVariant: unknown, names: readonly string[]): string | undefined {
  if (typeof targetVariant !== 'string') return undefined;
  if (names.includes(targetVariant)) return targetVariant;
  const folded = targetVariant.toLowerCase();
  const matches = names.filter((name) => name.toLowerCase() === folded);
  return matches.length === 1 ? matches[0] : undefined;
}
