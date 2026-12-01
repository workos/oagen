/**
 * What a compat snapshot records about its declared types, and the questions
 * the differ asks of it.
 *
 * A snapshot is a flat list of symbols. A type is a symbol others name as
 * their owner (an interface, a model class, a type alias, a service class, an
 * enum), its members are the `field` and `property` symbols it owns, its
 * supertypes are the entries of its `extends`, and a type alias also carries
 * the text it stands for (`aliasOf`). This module indexes that once per
 * snapshot (`declaredTypes`) and answers from the index:
 *
 *  - `declaresSupertype`: does a type declare, directly or through a chain,
 *    that it extends another?
 *  - `inputTypes`: which types do callers build, because a callable or a
 *    constructor takes them, and which of a type's members do they supply?
 *  - `outputTypes`: which types may callers read, because a callable returns
 *    them or a class exposes them, and which of a type's members?
 *  - `isObjectAlias`, `isRecordedByNameOnly`: does the snapshot record a type
 *    alias's members, or its name alone?
 *  - `recordedMembers`: which members does a value of a type have, each
 *    required or not, when the snapshot records them all?
 *  - `listedMembers`: which members does a caller that builds a type give,
 *    each required or not, whether or not a value may carry more?
 *
 * Every key read here is one an older snapshot lacks (`extends`, `aliasOf`,
 * `optional`, the members of an alias), so each answer is "no", "not
 * reachable" or "not recorded" where the snapshot does not say, never a
 * guess.
 */

import type { CompatSnapshot, CompatSymbol } from './ir.js';
import {
  keepsMember,
  mayTakeWhatItNames,
  supertypeName,
  typesTakenIn,
  WHOLE_TYPE,
  type TypePart,
} from './type-names.js';

/** One declared type of a snapshot. */
export interface DeclaredType {
  /** The type's own symbol. Undefined when the snapshot holds members that
   *  name an owner it has no symbol for. */
  symbol?: CompatSymbol;
  /** The `field` and `property` symbols the type owns. */
  members: CompatSymbol[];
  /** The `enum_member` symbols the type owns. */
  enumMembers: CompatSymbol[];
  /** Whether any symbol at all names the type as its owner: a member, a
   *  constructor, a method. */
  ownsSymbols: boolean;
}

/** A snapshot's declared types, by name (`CompatSymbol.fqName`). */
export type DeclaredTypes = ReadonlyMap<string, DeclaredType>;

/** Looking a declared type up by its name: a snapshot's `DeclaredTypes`, or
 *  two of them read one behind the other. */
export type TypeLookup = Pick<DeclaredTypes, 'get'>;

const TYPE_KINDS: ReadonlySet<string> = new Set(['alias', 'service_accessor', 'enum']);

/** Index a snapshot's declared types. */
export function declaredTypes(snapshot: CompatSnapshot): DeclaredTypes {
  const types = new Map<string, DeclaredType>();
  const typeNamed = (name: string): DeclaredType => {
    let type = types.get(name);
    if (!type) {
      type = { members: [], enumMembers: [], ownsSymbols: false };
      types.set(name, type);
    }
    return type;
  };
  for (const sym of snapshot.symbols) {
    if (typeof sym.ownerFqName === 'string') {
      const owner = typeNamed(sym.ownerFqName);
      owner.ownsSymbols = true;
      if (sym.kind === 'field' || sym.kind === 'property') owner.members.push(sym);
      else if (sym.kind === 'enum_member') owner.enumMembers.push(sym);
    } else if (typeof sym.fqName === 'string' && TYPE_KINDS.has(sym.kind)) {
      // The first symbol of a name is the type; a second one (a snapshot
      // put together by hand) adds nothing.
      typeNamed(sym.fqName).symbol ??= sym;
    }
  }
  return types;
}

/** The supertype entries a type's symbol carries; none when it has no
 *  `extends`, as every symbol of an older snapshot. */
function supertypeEntries(type: DeclaredType | undefined): string[] {
  const entries = type?.symbol?.extends;
  return Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === 'string') : [];
}

/**
 * Does `typeName` declare that it extends `supertype`, directly or through
 * the types it extends?
 *
 * `DetailedErrorBody extends ErrorBody` does, and so does a type that extends
 * `DetailedErrorBody`. The relation is the declared one, read from each
 * type's `extends` by name (`supertypeName`): two types with the same members
 * are unrelated here, an instantiation (`extends Partial<ErrorBody>`) declares
 * nothing, and a type is not its own supertype. A chain is followed only
 * through types the snapshot declares, each once, so a cycle ends.
 */
export function declaresSupertype(types: DeclaredTypes, typeName: string, supertype: string): boolean {
  if (typeName === supertype) return false;
  const seen = new Set<string>([typeName]);
  const pending = [typeName];
  while (pending.length > 0) {
    for (const entry of supertypeEntries(types.get(pending.pop()!))) {
      const name = supertypeName(entry);
      if (name === undefined || seen.has(name)) continue;
      if (name === supertype) return true;
      seen.add(name);
      pending.push(name);
    }
  }
  return false;
}

/**
 * The types callers build, as `inputTypes` finds them: each by its name, with
 * the first callable (its `fqName`) that leads to it, in snapshot order, for
 * the report to name. A type is here when a callable takes any part of it;
 * the two methods say which of its members that is.
 */
export interface InputTypes extends ReadonlyMap<string, string> {
  /**
   * The callable whose callers supply this member (a `field` or `property`
   * symbol, of this snapshot or of another one of the SDK) when they build
   * the type that owns it, or undefined when none does: no callable takes
   * the type, or each one that does takes a part the member is left out of
   * (`Omit<Owner, 'ownerId'>`, `Pick<Owner, 'name'>`).
   */
  member(member: CompatSymbol): string | undefined;
  /**
   * The callable whose callers have to supply this member once its type
   * declares it required: as `member`, less the callables that take the
   * type with no member required (`Partial<Owner>`).
   */
  requiredMember(member: CompatSymbol): string | undefined;
}

/**
 * The types callers build: every declared type reachable from the type of a
 * parameter of a callable or a constructor, with the members of it they
 * supply.
 *
 * A snapshot records no direction, so this is how one is told: a type a
 * callable takes is one a caller has to produce, and so is every type that
 * one is built from. From a type the walk goes on through
 *
 *  - the types of its members (`field` and `property` symbols),
 *  - its supertypes (`extends`), whose members a caller supplies as well,
 *  - the text a type alias stands for (`aliasOf`),
 *
 * and each text is read for every name it mentions and the part of that type
 * it takes (`typesTakenIn`): a union's members, an array's element, a
 * generic's arguments, each whole, and the argument of an `Omit`, a `Pick`
 * or a `Partial` less the members those leave out or no longer require. A
 * member a part leaves out is not one callers supply, so the walk does not
 * go on through its type; a supertype and what an alias stands for are taken
 * in the part their type is, since `Omit<Child, 'id'>` leaves out the `id`
 * `Child` inherits as well. One of the three names is TypeScript's wrapper
 * unless the snapshot declares a type under it: `Partial<Owner>` in an SDK
 * with a `Partial` of its own takes `Owner` whole, as any generic does.
 *
 * A type may be reached more than once, in parts that differ, and a member
 * counts as supplied when one of them keeps it: `create(options:
 * Omit<Owner, 'ownerId'>, owner: Owner)` takes `Owner` whole. A type is
 * walked once for each part no earlier one covers, and there are only so
 * many parts as the texts spell keys, so a type that refers to itself ends
 * the walk. A type that is both taken and returned counts as taken.
 *
 * Every constructor is a root, a service class's included, though the differ
 * does not compare those: `new Client(options)` is how `options` is built.
 */
export function inputTypes(snapshot: CompatSnapshot, types: DeclaredTypes = declaredTypes(snapshot)): InputTypes {
  return reachedFrom(types, parameterTypes(snapshot));
}

/**
 * The types callers may read, as `outputTypes` finds them: each by its name,
 * with the first callable or property (its `fqName`) that leads to it, in
 * snapshot order. A type is here when something hands any part of it to the
 * caller; the two methods say which of its members that is.
 */
export interface OutputTypes extends ReadonlyMap<string, string> {
  /**
   * The callable or property through which callers read this member (a
   * `field` or `property` symbol), or undefined when nothing hands it to
   * them: nothing leads to the type that owns it, or each way that does
   * hands a part the member is left out of (`Omit<Pet, 'failure'>`,
   * `Pick<Pet, 'name'>`).
   */
  member(member: CompatSymbol): string | undefined;
  /**
   * The callable or property through which callers read this member as one
   * that is there whenever its type declares it required: as `member`, less
   * the ways that hand the type with no member required (`Partial<Pet>`),
   * whose readers allow for a missing one already.
   */
  requiredMember(member: CompatSymbol): string | undefined;
}

/**
 * The types callers may read: every declared type reachable from what the
 * SDK hands them, with the members of it they are handed.
 *
 * It is `inputTypes` walked the other way, by the same steps: from a type on
 * through its members' types, its supertypes and the text an alias stands
 * for, each text read for every name it mentions and the part of that type
 * it takes (`typesTakenIn`). So a type returned as `Omit<Pet, 'failure'>`
 * hands no `failure`, one returned as `Pick<Pet, 'name'>` only its `name`,
 * and one returned as `Partial<Pet>` every member with none of them sure to
 * be there. What it starts from is
 *
 *  - what a callable returns,
 *  - the type of a class's property: of the client the caller holds, of an
 *    error it catches,
 *  - what a parameter may hand back. A callback's parameter is read by the
 *    caller that writes the callback (`on(handler: (event: PetEvent) =>
 *    void)`), and a generic that is not known to only hold its argument may
 *    hand it back the same way (`Handler<PetEvent>`, `WritableStream<Pet>`).
 *    Nothing in a type text says which of its names stand where a value is
 *    taken, so every text `inputTypes` walks that may take a value of what
 *    it names (`mayTakeWhatItNames`) is read here too, whole: a callback's
 *    result is counted as read beside its parameters. So are the members a
 *    type on that way has that no field lists (`unlistedMembers`), where
 *    their text may take a value the same way: the call signature of
 *    `interface PetHandler { (event: PetEvent): void }` is a callback as
 *    well, and an index signature (`[name: string]: Pet`) is one more member
 *    the caller supplies,
 *  - and every type none of the above leads to and no callable takes. An
 *    exported type the SDK itself neither takes nor hands out (a webhook's
 *    payload) is read by code the snapshot does not show, and so is every
 *    type it is built from.
 *
 * It errs on the side of "read". A type that is here may be one callers only
 * write (a callback's result, the argument of a `Record<string, …>` they
 * pass); a type that is not here is one a callable takes and nothing reads:
 * one callers only build.
 *
 * One reader it does not count: a caller that writes a method of one of the
 * SDK's classes itself, and reads there what the method is handed (a listener
 * written as a subclass of `abstract class PetListener`, a test double of the
 * client, a property with a function type that the caller assigns). A class's
 * method is recorded the same whether callers call it or write it, with no
 * `abstract` and none of the class's supertypes, and a class the SDK takes is
 * as often one of its own that it holds (the client a resource class is
 * constructed with) as one the caller writes. So what a method takes counts
 * as built, whoever takes its class. An interface's method is another matter:
 * it is a member with a function type, which the caller writes where a
 * parameter takes the interface, and is read as any callback is.
 *
 * The same holds as for `inputTypes`: a type may be reached in several parts,
 * a member counts as read when one of them keeps it, each type is walked once
 * for each part no earlier one covers, and a type that is both taken and
 * returned is in both. One step is this walk's own: from a type it also goes
 * on through the members no field lists, whose types a reader is handed as
 * it is the fields' (what a returned `{ (id: string): Pet }` returns).
 */
export function outputTypes(snapshot: CompatSnapshot, types: DeclaredTypes = declaredTypes(snapshot)): OutputTypes {
  const declares = (name: string): boolean => types.has(name);
  const handed: Origin[] = [];
  for (const sym of snapshot.symbols) {
    if (sym.kind === 'callable') handed.push({ name: sym.fqName, texts: [sym.returns?.name] });
    else if (sym.kind === 'property') handed.push({ name: sym.fqName, texts: [sym.typeRef?.name] });
  }
  // What the walk from the parameters meets that may take a value back out.
  const taken = reachedFrom(types, parameterTypes(snapshot), {
    onText: (text, origin) => {
      if (mayTakeWhatItNames(text, declares)) handed.push({ name: origin, texts: [text] });
    },
  });
  // A call signature of a type it leads to is a callback too. An index
  // signature is not: its values are more members the caller supplies.
  for (const [name, origin] of taken) {
    const texts = unlistedMemberTexts(types.get(name)).filter(
      (text) => typeof text === 'string' && mayTakeWhatItNames(text, declares),
    );
    if (texts.length > 0) handed.push({ name: origin, texts });
  }
  // The types neither walk leads to, each credited to itself. One that an
  // earlier one of them leads to is credited to that one.
  const ledTo = reachedFrom(types, handed, { unlistedMembers: true });
  for (const name of types.keys()) {
    if (!taken.has(name) && !ledTo.has(name)) handed.push({ name, texts: [], types: [name] });
  }
  return reachedFrom(types, handed, { unlistedMembers: true });
}

/** The texts of the members a type has that no field lists, where its
 *  symbol records them (`CompatSymbol.unlistedMembers`). */
function unlistedMemberTexts(type: DeclaredType | undefined): unknown[] {
  const texts = type?.symbol?.unlistedMembers;
  return Array.isArray(texts) ? texts : [];
}

/** What a walk starts from: the type texts of one callable or property. */
interface Origin {
  /** The `fqName` the types these texts lead to are credited to. */
  name: string;
  texts: unknown[];
  /** Declared types the walk starts from by their names, each whole. */
  types?: string[];
}

/** The parameters of every callable and constructor: where `inputTypes` starts. */
function parameterTypes(snapshot: CompatSnapshot): Origin[] {
  const origins: Origin[] = [];
  for (const sym of snapshot.symbols) {
    if (sym.kind !== 'callable' && sym.kind !== 'constructor') continue;
    if (!Array.isArray(sym.parameters)) continue;
    origins.push({ name: sym.fqName, texts: sym.parameters.map((param) => param?.type?.name) });
  }
  return origins;
}

/**
 * The declared types reachable from `origins`, each with the parts it is
 * reached in: the walk `inputTypes` and `outputTypes` share (see the first
 * for its steps). `onText` is told every type text the walk reads, with the
 * origin that led to it; `unlistedMembers` makes it go on from a type through
 * the members no field lists as well.
 */
function reachedFrom(
  types: DeclaredTypes,
  origins: Origin[],
  {
    onText,
    unlistedMembers = false,
  }: { onText?: (text: string, origin: string) => void; unlistedMembers?: boolean } = {},
): InputTypes {
  const reachedBy = new Map<string, string>();
  const reached = new Map<string, Reached[]>();
  const pending: Reached[] = [];
  // A type the snapshot declares under the name of one of TypeScript's
  // wrappers is the SDK's own, and is read as any other of its types.
  const declares = (name: string): boolean => types.has(name);
  const arrive = (name: string, part: TypePart, callable: string): void => {
    if (!types.has(name)) return;
    let parts = reached.get(name);
    if (parts === undefined) {
      parts = [];
      reached.set(name, parts);
      reachedBy.set(name, callable);
    }
    if (parts.some((earlier) => covers(earlier.part, part))) return;
    const next = { name, part, callable };
    parts.push(next);
    pending.push(next);
  };
  const reach = (typeText: unknown, callable: string, part: TypePart = WHOLE_TYPE, membersRecorded = false): void => {
    if (typeof typeText !== 'string') return;
    onText?.(typeText, callable);
    for (const taken of typesTakenIn(typeText, { part, declares, membersRecorded })) {
      arrive(taken.name, taken.part, callable);
    }
  };

  for (const origin of origins) {
    for (const text of origin.texts) reach(text, origin.name);
    for (const name of origin.types ?? []) arrive(name, WHOLE_TYPE, origin.name);
    // Follow what this origin reaches before the next one starts, so each
    // type is credited to the first one that leads to it.
    while (pending.length > 0) {
      const { name, part, callable } = pending.shift()!;
      const type = types.get(name)!;
      for (const member of type.members) {
        if (keepsMember(part, memberName(member))) reach(member.typeRef?.name, callable);
      }
      for (const entry of supertypeEntries(type)) reach(entry, callable, part);
      // An alias that records its members has just been followed through
      // the ones the part keeps: the object type its text writes in place
      // holds the same members, the ones the part leaves out included.
      reach(type.symbol?.aliasOf, callable, part, isObjectAlias(type));
      if (unlistedMembers) for (const text of unlistedMemberTexts(type)) reach(text, callable);
    }
  }

  const through = (member: CompatSymbol, required: boolean): string | undefined => {
    const parts = typeof member.ownerFqName === 'string' ? reached.get(member.ownerFqName) : undefined;
    const name = memberName(member);
    return parts?.find(({ part }) => keepsMember(part, name) && !(required && part.optional))?.callable;
  };
  return Object.assign(reachedBy, {
    member: (member: CompatSymbol) => through(member, false),
    requiredMember: (member: CompatSymbol) => through(member, true),
  });
}

/** One way a type is reached: the part of it taken, and the callable (or,
 *  from `outputTypes`, the property) that leads there. */
interface Reached {
  name: string;
  part: TypePart;
  callable: string;
}

/** Whether a part takes every member another does, and requires every member
 *  the other requires: reaching a type in `part` then adds nothing to having
 *  reached it in `earlier`. */
function covers(earlier: TypePart, part: TypePart): boolean {
  if (earlier.optional && !part.optional) return false;
  if (earlier.only) return part.only && [...part.keys].every((key) => earlier.keys.has(key));
  return [...earlier.keys].every((key) => !keepsMember(part, key));
}

/** A member's own name, as an `Omit` or a `Pick` lists it: its `fqName`
 *  without its owner's in front, and without the quotes a member the source
 *  writes in quotes may be recorded with (`Owner."owner-id"`). */
function memberName(member: CompatSymbol): string {
  const { fqName, ownerFqName } = member;
  if (typeof fqName !== 'string') return '';
  const name =
    typeof ownerFqName === 'string' && fqName.startsWith(`${ownerFqName}.`)
      ? fqName.slice(ownerFqName.length + 1)
      : fqName;
  const quote = name[0];
  return name.length > 1 && (quote === '"' || quote === "'") && name.endsWith(quote) ? name.slice(1, -1) : name;
}

/** A type alias whose members the snapshot records: it carries the text it
 *  stands for and, as every type with recorded members, an `extends`. */
export function isObjectAlias(type: DeclaredType | undefined): boolean {
  return typeof type?.symbol?.aliasOf === 'string' && type.symbol.extends !== undefined;
}

/**
 * A type the snapshot records by name alone: an `alias` symbol with no
 * `extends` and nothing that names it as an owner. That is every type alias
 * of a snapshot written before aliases carried members, and an alias that is
 * not an object type in one written since (a union, a mapped type, a
 * reference to another type). Such a symbol says nothing about the type's
 * members, not that it has none.
 */
export function isRecordedByNameOnly(type: DeclaredType | undefined): boolean {
  return type?.symbol?.kind === 'alias' && type.symbol.extends === undefined && !type.ownsSymbols;
}

/** A member of a type, as `recordedMembers` reads it. */
export interface RecordedMember {
  /** The member's type text: as the extractor's checker resolves it where
   *  the snapshot records that beside the text baselines hold
   *  (`CompatSymbol.resolvedType`), `typeRef.name` otherwise. */
  type: string;
  /** Whether a caller that builds the type may leave the member out. */
  optional: boolean;
  /** The names the member's type text uses that the SDK declares itself and
   *  the snapshot does not record, as the member's symbol lists them
   *  (`CompatSymbol.localNames`) and as they stand there, whatever the key
   *  holds. Undefined when the symbol has no such key. */
  localNames?: unknown;
}

/**
 * Every member a value of `typeName` has, by the member's own name, or
 * undefined when the snapshot does not record them all.
 *
 * It records them all for a type whose symbol carries `extends` (an
 * interface, a model class, a type alias of an object shape) when
 *
 *  - the extractor says the fields are all a value may carry
 *    (`hasUnlistedMembers: false`): no index signature takes other keys, no
 *    call signature makes the value a function,
 *  - each symbol the type owns as a member is a `field` with a type text and
 *    an `optional` that is `true` or `false`, and
 *  - each supertype its `extends` names, directly or through a chain, is a
 *    name alone (`supertypeName`) of a type the snapshot records the same
 *    way.
 *
 * The members are the type's own and, beside them, the ones of the types it
 * extends: an extractor may list an inherited member under the subtype
 * (TypeScript's does, with the type the subtype gives it) or under the
 * supertype only. The type's own record of a member is the one read; a
 * member it does not list, and two of the types it extends declare
 * differently, is not one this can settle.
 *
 * Undefined, then, for a type alias recorded by name only, a class
 * (`service_accessor`, whose properties carry no `optional`), an enum, a type
 * with a field whose optionality the extractor could not tell, a type with
 * an index signature or from an extractor that does not say, a type that
 * extends an instantiation (`extends Partial<Base>`) or a type the snapshot
 * does not declare, and every type of a snapshot written before the keys
 * existed. Each type of a chain is read once, so a cycle ends.
 */
export function recordedMembers(types: TypeLookup, typeName: string): ReadonlyMap<string, RecordedMember> | undefined {
  return membersWithInherited(types, typeName, ownMembers);
}

/**
 * Every member the snapshot lists for `typeName`, by the member's own name
 * and each required or not, or undefined when it does not say that of each.
 *
 * This is `recordedMembers` without its first condition: the type need not
 * say that its fields are all a value may carry (`hasUnlistedMembers`), which
 * only the extractor of a language that accepts a value by its shape states.
 * So it answers for the model, struct and data class of every other
 * extractor too, and for another question: not which values a type takes,
 * but what a caller that builds one has to give. A member no field lists (an
 * index signature) is none a builder has to give.
 *
 * Undefined, as there, for a type alias recorded by name only, a class, an
 * enum, a type with a member whose optionality the extractor could not tell
 * (a `TypedDict`, a snapshot written before the key), a type that extends an
 * instantiation or a type the snapshot does not declare.
 */
export function listedMembers(types: TypeLookup, typeName: string): ReadonlyMap<string, RecordedMember> | undefined {
  return membersWithInherited(types, typeName, ownListedMembers);
}

/** A type's members and, beside them, the ones of the types it extends, each
 *  type read by `own`: undefined when one of them has no answer. */
function membersWithInherited(
  types: TypeLookup,
  typeName: string,
  own: (type: DeclaredType | undefined, typeName: string) => Map<string, RecordedMember> | undefined,
): ReadonlyMap<string, RecordedMember> | undefined {
  const members = own(types.get(typeName), typeName);
  if (members === undefined) return undefined;
  const inherited = new Map<string, RecordedMember>();
  const seen = new Set<string>([typeName]);
  const pending = [typeName];
  while (pending.length > 0) {
    // `own` answered for every type that gets here, so each has an `extends`
    // list.
    for (const entry of types.get(pending.pop()!)?.symbol?.extends ?? []) {
      const supertype = typeof entry === 'string' ? supertypeName(entry) : undefined;
      if (supertype === undefined) return undefined;
      if (seen.has(supertype)) continue;
      seen.add(supertype);
      const supertypeMembers = own(types.get(supertype), supertype);
      if (supertypeMembers === undefined) return undefined;
      for (const [name, member] of supertypeMembers) {
        if (members.has(name)) continue;
        const other = inherited.get(name);
        if (other !== undefined && (other.type !== member.type || other.optional !== member.optional)) return undefined;
        inherited.set(name, member);
      }
      pending.push(supertype);
    }
  }
  for (const [name, member] of inherited) members.set(name, member);
  return members;
}

/** The members a type's own symbols record, or undefined when the type is
 *  not one whose members are recorded, one of them is not a whole record, or
 *  the snapshot does not say they are all a value may carry. */
function ownMembers(type: DeclaredType | undefined, typeName: string): Map<string, RecordedMember> | undefined {
  return type?.symbol?.hasUnlistedMembers === false ? ownListedMembers(type, typeName) : undefined;
}

/** The members a type's own symbols list, whether or not a value may carry
 *  more: undefined when the type is not one whose members are recorded or
 *  one of them is not a whole record. */
function ownListedMembers(type: DeclaredType | undefined, typeName: string): Map<string, RecordedMember> | undefined {
  if (type?.symbol?.kind !== 'alias' || !Array.isArray(type.symbol.extends)) return undefined;
  const members = new Map<string, RecordedMember>();
  for (const member of type.members) {
    const name = ownName(member, typeName);
    // A field with a recorded optionality is compared by its resolved type
    // where it carries one, as the classifier compares it.
    const text = typeof member.resolvedType === 'string' ? member.resolvedType : member.typeRef?.name;
    if (member.kind !== 'field' || name === '' || typeof text !== 'string' || typeof member.optional !== 'boolean') {
      return undefined;
    }
    // A second symbol of a name (a snapshot put together by hand) adds
    // nothing, as a second type symbol does not.
    if (!members.has(name)) {
      members.set(name, {
        type: text,
        optional: member.optional,
        ...(member.localNames !== undefined ? { localNames: member.localNames } : {}),
      });
    }
  }
  return members;
}

/** A symbol's name under its owner's: `timeout` for `Options.timeout`. Empty
 *  when the symbol is not named so. */
function ownName(member: CompatSymbol, typeName: string): string {
  return typeof member.fqName === 'string' && member.fqName.startsWith(`${typeName}.`)
    ? member.fqName.slice(typeName.length + 1)
    : '';
}

/** What a snapshot records of an object type under the type's own symbols
 *  (`ownRecord`). */
export interface OwnRecord {
  /** The members its `field` symbols list, by the member's own name. */
  members: ReadonlyMap<string, RecordedMember>;
  /** The entries of its `extends`, as written. */
  supertypes: readonly string[];
  /** The members no field lists, each as a text (`unlistedMembers`); none
   *  when the fields are all a value may carry. */
  unlistedMembers: readonly string[];
}

/**
 * What the snapshot records of `typeName` itself, or undefined when that is
 * not all there is to say of the type beside what its supertypes add.
 *
 * `recordedMembers` answers what a value of a type carries, and so has no
 * answer for a type with an index signature or one that extends an
 * instantiation. This answers another question, for those types as well: do
 * two snapshots declare the type alike? They do when each records the same
 * here and every type the texts name is declared alike in turn.
 *
 * Undefined for anything but a type whose symbol carries `extends` with a
 * text per entry and whose members are each a `field` with a type text and
 * an `optional` that is `true` or `false`; for a type that does not say
 * whether its fields are all a value may carry (`hasUnlistedMembers`); and
 * for one that says they are not without a text for each member they leave
 * out (`unlistedMembers`).
 */
export function ownRecord(types: TypeLookup, typeName: string): OwnRecord | undefined {
  const type = types.get(typeName);
  const symbol = type?.symbol;
  const members = ownListedMembers(type, typeName);
  if (symbol === undefined || members === undefined || !isTextList(symbol.extends)) return undefined;
  if (symbol.hasUnlistedMembers === false) return { members, supertypes: symbol.extends, unlistedMembers: [] };
  if (symbol.hasUnlistedMembers !== true || !isTextList(symbol.unlistedMembers)) return undefined;
  // A type that has such members and no text for any does not say what they are.
  if (symbol.unlistedMembers.length === 0) return undefined;
  return { members, supertypes: symbol.extends, unlistedMembers: symbol.unlistedMembers };
}

/**
 * The type parameters a declared type takes, by name and in order; none for
 * a symbol without the key (a type that takes none, an extractor that does
 * not read them, an older snapshot). Undefined when the key holds anything
 * but a list of names.
 */
export function typeParametersOf(symbol: CompatSymbol): readonly string[] | undefined {
  if (symbol.typeParameters === undefined) return [];
  return isTextList(symbol.typeParameters) ? symbol.typeParameters : undefined;
}

/**
 * The members of an enum, each by its own name with its value, or undefined
 * when the snapshot does not record them: a type that is no enum, an enum no
 * member names as its owner (nothing then says what a caller may pass), a
 * member without a value.
 */
export function recordedEnumMembers(
  types: TypeLookup,
  typeName: string,
): ReadonlyMap<string, string | number> | undefined {
  const type = types.get(typeName);
  if (type?.symbol?.kind !== 'enum' || type.enumMembers.length === 0) return undefined;
  const values = new Map<string, string | number>();
  for (const member of type.enumMembers) {
    const name = ownName(member, typeName);
    if (name === '' || (typeof member.value !== 'string' && typeof member.value !== 'number')) return undefined;
    // A second symbol of a name adds nothing, as a second field does not.
    if (!values.has(name)) values.set(name, member.value);
  }
  return values;
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((text) => typeof text === 'string');
}
