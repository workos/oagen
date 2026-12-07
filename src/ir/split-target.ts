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
 * This is the one rule for "which model does this wrapper name". Each reader
 * of a `targetVariant` gives the function the name of each model of its
 * spec, and then asks its own question about the model that comes back: the
 * check of the `split` wrappers (`validateSplitTargets`: is it a variant of
 * the body?), the narrow step of a public-client run (`narrowHint`,
 * `renameSplitTargets`: does it stay, does it have a copy?) and the snippets
 * (`collectWrapperArgs`: which fields?). A reader that compared the name
 * with a shorter list, the variants of one operation for example, could
 * read `CODEGrant` as the variant `CodeGrant` where another reader finds a
 * model `CODEGrant`.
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
