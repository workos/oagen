/**
 * One name for each member that a symbol keys, in two snapshots that the
 * differ compares.
 *
 * The `nodeExtractor` records such a member with the key in brackets:
 * `PetPage.[Symbol.asyncIterator]`, or `Tagged.[tag]` for a `unique symbol`
 * of the SDK. Before, it recorded the name of the type checker,
 * `PetPage.__@asyncIterator@12`. The number is an id that changes from one
 * extract to the next. An interface also had a second record for a property
 * signature, with the name as the source writes it (`[Symbol.toStringTag]`).
 *
 * A baseline with the old names is still a correct baseline. The differ reads
 * an old name as the name in brackets, by these rules:
 *
 *  1. Two records of one interface member in one snapshot are one member: the
 *     old name, and `[Symbol.<name>]` or `[<name>]` with the same type and
 *     the same optionality. The record with the old name takes the name in
 *     brackets, and the second record goes. The rule does not apply when the
 *     type also records the name in brackets in quotes (`'[tag]'`): the name
 *     in brackets is then a string key, and the two records are two members.
 *  2. An old name in one snapshot and one old name with the same key on the
 *     same type in the other snapshot are one member. The candidate takes
 *     the name of the baseline.
 *  3. An old name in one snapshot is the member `[Symbol.<name>]` or
 *     `[<name>]` of the same type in the other snapshot, when that snapshot
 *     has one of the two and no old name with that key.
 *
 * An old name does not tell a well-known symbol from a symbol of the SDK with
 * the same name. Thus a rule applies only when one member fits. With no
 * member or with two members, the snapshots stay as they are. The differ then
 * reports the old name as removed.
 *
 * A rule only gives one member one name. It removes no member from a
 * snapshot other than the second record of rule 1, and a member that only one
 * snapshot has is reported as before.
 *
 * The extractor still records the name of the type checker for a symbol-keyed
 * member that has the same name in brackets as another member of its type.
 * Rule 2 reads the two names of such a member in two snapshots as one member.
 *
 * A limit: a name does not say whether a symbol or a string keys the member.
 * The string key `'[Symbol.iterator]'` has the name `[Symbol.iterator]` too.
 * One type that has the two keys records them apart. But a symbol key in one
 * snapshot and a string key with that text in the other snapshot are one
 * member to the differ. Rule 1 has the same limit for a string key that has
 * no record in quotes: a method signature, or a member from a supertype.
 */

import type { CompatSnapshot, CompatSymbol } from './ir.js';

/** A member name of the old form: `__@<name>@<id>`. */
const OLD_NAME = /^__@(.+)@\d+$/;

/** The name of the key in an old name (`iterator` in `__@iterator@12`). */
const keyOf = (name: string): string | undefined => OLD_NAME.exec(name)?.[1];

/** The two names in brackets that an old name can stand for. */
const bracketNames = (key: string): string[] => [`[Symbol.${key}]`, `[${key}]`];

/** The members of each type of a snapshot, by the name of the member. */
type MembersOfTypes = Map<string, Map<string, CompatSymbol>>;

function membersOfTypes(snapshot: CompatSnapshot): MembersOfTypes {
  const members: MembersOfTypes = new Map();
  for (const symbol of snapshot.symbols) {
    const owner = symbol.ownerFqName;
    if (typeof owner !== 'string' || typeof symbol.fqName !== 'string') continue;
    if (!symbol.fqName.startsWith(`${owner}.`)) continue;
    const ofOwner = members.get(owner) ?? new Map<string, CompatSymbol>();
    members.set(owner, ofOwner);
    ofOwner.set(symbol.fqName.slice(owner.length + 1), symbol);
  }
  return members;
}

/** The name that a rule gives a member with an old name; undefined when the rule does not apply. */
type Rule = (key: string, name: string, own: ReadonlyMap<string, CompatSymbol>, owner: string) => string | undefined;

/**
 * The snapshot with each old name that `rule` gives a new name. A type with
 * two old names of one key is not changed: the rule cannot tell them apart.
 * A record that has the new name already is the second record of rule 1.
 */
function renamed(snapshot: CompatSnapshot, rule: Rule): CompatSnapshot {
  const renames = new Map<string, string>();
  for (const [owner, own] of membersOfTypes(snapshot)) {
    const oldNames = [...own.keys()].filter((name) => keyOf(name) !== undefined);
    for (const name of oldNames) {
      const key = keyOf(name) as string;
      if (oldNames.filter((other) => keyOf(other) === key).length > 1) continue;
      const newName = rule(key, name, own, owner);
      if (newName !== undefined && newName !== name) renames.set(`${owner}.${name}`, `${owner}.${newName}`);
    }
  }
  if (renames.size === 0) return snapshot;
  const taken = new Set(renames.values());
  const symbols = snapshot.symbols.flatMap((symbol) => {
    const fqName = renames.get(symbol.fqName);
    if (fqName === undefined) return taken.has(symbol.fqName) ? [] : [symbol];
    // The id and the display name hold the full name: `method:PetPage.__@asyncIterator@12#0`.
    const swap = (text: string): string =>
      typeof text === 'string' ? text.replace(symbol.fqName, () => fqName) : text;
    return [{ ...symbol, id: swap(symbol.id), fqName, displayName: swap(symbol.displayName) }];
  });
  return { ...snapshot, symbols };
}

/**
 * The names that an interface also records for a string key with this text,
 * as a source writes the key: `'[tag]'`, `"[tag]"`, `['[tag]']`, `["[tag]"]`.
 */
const quotedNames = (name: string): string[] => [`'${name}'`, `"${name}"`, `['${name}']`, `["${name}"]`];

/**
 * Rule 1: the second record of an interface member in the same snapshot.
 *
 * A record with the name in brackets is not a second record when the type
 * also records that name in quotes. It is then a string key of its own
 * (`'[tag]': string` beside `[tag]: string`), and the old name is a member of
 * its own too.
 */
const writtenTwice: Rule = (key, name, own) => {
  const [written, ...more] = bracketNames(key).filter((bracketName) => own.has(bracketName));
  if (written === undefined || more.length > 0) return undefined;
  if (quotedNames(written).some((quoted) => own.has(quoted))) return undefined;
  const [old, second] = [own.get(name), own.get(written)];
  const oneMember =
    old?.kind === 'field' &&
    second?.kind === 'field' &&
    old.typeRef?.name === second.typeRef?.name &&
    old.optional === second.optional;
  return oneMember ? written : undefined;
};

/** Rules 2 and 3: the one member of the same type in the other snapshot. */
const pairedWith =
  (others: MembersOfTypes, takeOldName: boolean): Rule =>
  (key, _name, own, owner) => {
    const theirs = others.get(owner);
    if (theirs === undefined) return undefined;
    const oldNames = [...theirs.keys()].filter((other) => keyOf(other) === key);
    if (oldNames.length > 0) return takeOldName && oldNames.length === 1 ? oldNames[0] : undefined;
    const [inBrackets, ...more] = bracketNames(key).filter((bracketName) => theirs.has(bracketName));
    return more.length === 0 && inBrackets !== undefined && !own.has(inBrackets) ? inBrackets : undefined;
  };

const hasOldName = (snapshot: CompatSnapshot | undefined): boolean =>
  snapshot?.symbols.some((symbol) => typeof symbol.fqName === 'string' && symbol.fqName.includes('.__@')) === true;

/**
 * The two snapshots of a diff, and the whole baseline of its context, with
 * one name for each member that a symbol keys (see the rules above). The
 * candidate is paired with the whole baseline where the diff has one, so that
 * a member the scope leaves out keeps one name too.
 */
export function withOneNameForEachSymbolKey<Context extends { unscopedBaseline?: CompatSnapshot }>(
  baseline: CompatSnapshot,
  candidate: CompatSnapshot,
  context: Context | undefined,
): [CompatSnapshot, CompatSnapshot, Context | undefined] {
  if (![baseline, candidate, context?.unscopedBaseline].some(hasOldName)) return [baseline, candidate, context];
  const [old, next] = [renamed(baseline, writtenTwice), renamed(candidate, writtenTwice)];
  const whole = context?.unscopedBaseline && renamed(context.unscopedBaseline, writtenTwice);
  const toCandidate = pairedWith(membersOfTypes(next), false);
  return [
    renamed(old, toCandidate),
    renamed(next, pairedWith(membersOfTypes(whole ?? old), true)),
    context && whole ? { ...context, unscopedBaseline: renamed(whole, toCandidate) } : context,
  ];
}
