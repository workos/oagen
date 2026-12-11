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
 *  - `certainOutputTypes`: which of those does the snapshot show them being
 *    handed, with nothing taken on trust?
 *  - `isObjectAlias`, `isRecordedByNameOnly`: does the snapshot record a type
 *    alias's members, or its name alone?
 *  - `isModelConstructor`: is a symbol the constructor of a model, with its
 *    parameters?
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
  awaitedType,
  constrainedKeys,
  identifiersIn,
  indexSignature,
  keepsMember,
  mayTakeWhatItNames,
  objectTypeMembers,
  supertypeName,
  typeParameterConstraint,
  typesPlacedIn,
  typesTakenIn,
  singleArgumentGeneric,
  unionMembers,
  withIndexedAccesses,
  withoutUnionMembers,
  withTypeArguments,
  WHOLE_TYPE,
  type Alternatives,
  type ConstrainedKeys,
  type PlacedType,
  type TakenType,
  type TakenTypesOptions,
  type TypePart,
  type WrittenMembers,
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
 * parameter of a callable or of the constructor of a class, with the members
 * of it they supply.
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
 * Every constructor of a class is a root, a service class's included, though
 * the differ does not compare those: `new Client(options)` is how `options`
 * is built. The constructor of a model is not a root (`parametersOf`): its
 * own changes say what a caller that builds the model must change.
 */
export function inputTypes(snapshot: CompatSnapshot, types: DeclaredTypes = declaredTypes(snapshot)): InputTypes {
  return reachedFrom(types, parameterTypes(snapshot, types));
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
  const taken = reachedFrom(types, parameterTypes(snapshot, types), {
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

/**
 * The types the snapshot shows callers being handed, with the members of each
 * they read: `outputTypes` with nothing taken on trust.
 *
 * `outputTypes` errs on the side of "read", which is right for a rule that
 * withholds a downgrade. A rule that reports a break for what a reader finds
 * needs the reader to be there, so this one errs the other way. It is the
 * same walk, by the same steps, from fewer places and read more narrowly:
 *
 *  - It starts from what a callable returns and from the type of a class's
 *    property, as `outputTypes` does, and from the parameters of every
 *    callable and of every constructor of a class, which callers build. A
 *    type nothing takes or hands out is not read: the snapshot shows no
 *    reader of it.
 *  - Each text is read for the names it places (`typesPlacedIn`), and not for
 *    every name it mentions. What a value holds stands on the value's own
 *    side: handed to callers when they are handed the value, built by them
 *    when they build it. What a function in the text takes stands on the
 *    other side. So `on(handler: (event: PetEvent) => void)` hands callers a
 *    `PetEvent`, `each(build: () => Pet)` hands them none, and the same holds
 *    for a callback among the members of the options a method takes. A name
 *    the text does not place (under a generic that is not known to hold its
 *    argument, in a conditional type) leads nowhere.
 *  - A generic the SDK declares is followed through its own declaration: its
 *    type parameters (`typeParameters`) stand for the arguments it is written
 *    with wherever a member, a supertype or its alias text names them. With
 *    `Page<T> { data: T[] }` a returned `Page<Pet>` hands callers a `Pet`;
 *    with `Sink<T> { accept: (value: T) => void }` a returned `Sink<Pet>`
 *    takes one, and with `type Handler<T> = (event: T) => void` a parameter
 *    typed `Handler<PetEvent>` hands one out. A type that records no type
 *    parameters (a class, an older snapshot) or is written with another
 *    number of arguments is reached itself, and its arguments lead nowhere.
 *  - A member a type lists itself is read there, and not again off the types
 *    it extends: `interface NamedPet extends Pet { name: string }` hands out
 *    a `name` that is there whatever `Pet` says of its own. For the same
 *    reason an alias that records its members is read through them and not
 *    through the text it stands for (`Pet & { name: string }`).
 *  - A member no field lists (`unlistedMembers`) is read as a member written
 *    in place is, where its type is reached whole: an index signature holds
 *    its type, and a call signature takes its parameters and hands out its
 *    result, so `interface PetHandler { (event: PetEvent): void }` in a
 *    parameter hands callers a `PetEvent`.
 *  - A type handed out beside the other members of a union, or amid the
 *    other members of an intersection, is read for what a reader can count
 *    on there (`standingIn`). Beside a type the reader cannot tell it from,
 *    a member is sure to be there (`requiredMember`) only where the other
 *    requires one of that name and type as well: `Pet | Partial<Pet>`,
 *    `Pet | { id?: string; name?: string }` and `Pet | Draft` with a `Draft`
 *    that declares `name?` hand out a `name` whoever reads allows to be
 *    missing already. An intersection beside the type is one alternative,
 *    with the members of all its operands. Amid a type that requires a member of that name
 *    (`Pet & { name: string }`), the member is there whatever `Pet` says,
 *    for as long as that type requires it: where `later`, the snapshot the
 *    answer is compared with, has the other's member optional or gone, the
 *    two may be left out together and the type's own is counted on. The
 *    type of a member stands with what the others give a member of that
 *    name, and the same is asked of it in turn: `Pet & { owner: { name:
 *    string } }` hands out an `owner` that is an `Owner` amid `{ name:
 *    string }`. What they give the member says more of what the member's
 *    own value holds as well (`box: { value: Owner }` amid a `box:
 *    StrongBox`), and that is not carried there, so it is then not read.
 *    Where one of them does not say which members it has (a type
 *    the SDK does not declare, a `Record`, a generic, a type whose members
 *    the snapshot does not record whole), nothing is counted on and nothing
 *    followed.
 *  - The names that are the value of what an alias stands for, or of what a
 *    type extends, are the type itself and stand in the same company
 *    (`type Same = Pet`, `type MaybePet = Pet | null`). What that value
 *    holds does not: the `name` that `Pets & { name: string }` requires is
 *    the array's, and no element's of `type Pets = Pet[]`. It is read where
 *    that is all a reader finds there (`holdsAlone`): beside nothing a
 *    member does not tell the type from, beside no array, function or
 *    promise unless the snapshot shows the type to be an object of named
 *    members and nothing else, and amid no type with a member of the name
 *    it is held under (`type Held = { value: Owner } | null` amid a `value:
 *    StrongOwner`).
 *  - A name the carrier of a text lists among the names the SDK declares
 *    for itself (`localNames`: a type parameter in scope, an interface the
 *    entry point does not export) is not the type the snapshot declares
 *    under that name, and is left out. A return and a class's property carry
 *    no such list. They are read under what the callable's own parameters
 *    list, and under what the parameters of the class's other callables list
 *    of the class and of its module; so a type parameter a method declares
 *    for itself and takes in no parameter is read as the snapshot's type of
 *    that name.
 *  - An indexed access by a type parameter (`PetEvents[K]`) names no type by
 *    itself. A caller chooses the type parameters of a callable, so the
 *    access stands for the type of each member the parameter can name. Each
 *    text is read again for each of those members, with the member's type
 *    in place of the access (`indexedBy`): `(payload: PetEvents[K]) => void`
 *    as `(payload: Pet) => void`, which is the text a literal key has. So
 *    `on<K extends keyof PetEvents>(event: K, listener: (payload: PetEvents[K]) => void)`
 *    hands callers the type of each member of `PetEvents`. The access is
 *    read only where the snapshot gives a definite set of members; any
 *    other access places no type. A generic around the access that the type
 *    checker resolves once the key is known (`NonNullable<…>`,
 *    `Exclude<…, undefined>`, `Awaited<…>`) is written as what it comes to.
 *
 * Only what is reached on the callers' side is in the answer: a type they
 * build is walked for the callbacks it may hold, and is not one they are
 * handed. A type both built and handed is in it. Parts and types that refer
 * to themselves are read as `inputTypes` reads them.
 *
 * So every member in the answer is one a caller can read through the
 * callable or property it is credited to. It knows the surface only as the
 * snapshot records it: every callable is taken for one the SDK implements
 * and its callers call.
 */
export function certainOutputTypes(
  snapshot: CompatSnapshot,
  types: DeclaredTypes = declaredTypes(snapshot),
  later?: TypeLookup,
): OutputTypes {
  // A callable's return and a class's property carry no `localNames`. The
  // parameters do, and list the type parameters in scope beside the SDK's
  // own names their texts use. So a return is read under what the callable's
  // own parameters list, and a return and a property under what the
  // parameters of the class's other callables list of the class and of its
  // module: everything but the type parameters each of those signatures
  // declares for itself, which are in scope nowhere else.
  const ofClass = new Map<string, unknown[]>();
  for (const sym of snapshot.symbols) {
    const lists = parametersOf(sym, types)?.local;
    if (lists === undefined || typeof sym.ownerFqName !== 'string') continue;
    const shared = ofClass.get(sym.ownerFqName) ?? [];
    shared.push(...lists.map(withoutOwnTypeParameters));
    ofClass.set(sym.ownerFqName, shared);
  }
  // The callable's own parameters also say what each of its type parameters
  // is: the text of the list that declares it. The return keeps that text,
  // because an indexed access by a type parameter is read by its constraint.
  const inScope = (sym: CompatSymbol): unknown[] => [
    mergedLocalNames(
      typeof sym.ownerFqName === 'string' ? (ofClass.get(sym.ownerFqName) ?? []) : [],
      parametersOf(sym, types)?.local ?? [],
    ),
  ];
  const origins: Origin[] = [];
  for (const sym of snapshot.symbols) {
    if (sym.kind === 'callable') origins.push({ name: sym.fqName, texts: [sym.returns?.name], local: inScope(sym) });
    else if (sym.kind === 'property')
      origins.push({ name: sym.fqName, texts: [sym.typeRef?.name], local: inScope(sym) });
    const parameters = parametersOf(sym, types);
    if (parameters !== undefined) origins.push({ ...parameters, across: true });
  }
  return reachedFrom(types, origins, {
    read: typesPlacedIn,
    ownMembersFirst: true,
    unlistedMembers: true,
    localNames: true,
    later,
    ownNames: ownNamesOf(snapshot),
  });
}

/**
 * Each name that a carrier of the snapshot lists as the SDK's own: a symbol's
 * `localNames` and each parameter's. `true` where one of them is no list of
 * names, which says that its texts use such names and not which.
 */
function ownNamesOf(snapshot: CompatSnapshot): ReadonlySet<string> | true {
  const names = new Set<string>();
  for (const sym of snapshot.symbols) {
    const lists = [sym.localNames, ...(Array.isArray(sym.parameters) ? sym.parameters : []).map((p) => p?.localNames)];
    for (const list of lists) {
      if (list === undefined) continue;
      if (typeof list !== 'object' || list === null || Array.isArray(list)) return true;
      for (const name of Object.keys(list)) names.add(name);
    }
  }
  return names;
}

/** What a walk starts from: the type texts of one callable or property. */
interface Origin {
  /** The `fqName` the types these texts lead to are credited to. */
  name: string;
  texts: unknown[];
  /** Beside each text, the names its carrier declares for itself
   *  (`CompatParameter.localNames`); none where it lists none. */
  local?: unknown[];
  /** Declared types the walk starts from by their names, each whole. */
  types?: string[];
  /** Whether a value of these texts goes the other way than the values the
   *  walk answers for: a parameter's, in a walk of what callers are handed. */
  across?: boolean;
}

/**
 * Whether a symbol is the constructor of a model: a `constructor` with a
 * list of parameters, below a type that records its members as fields (an
 * `alias` symbol: an interface, a data class, a dataclass, a struct). The
 * bridge writes one from `ApiInterface.constructorParams`.
 *
 * It is not the constructor of a class (below a `service_accessor`), which
 * the differ does not compare. It is not the `constructor` symbol without
 * parameters that says only that a model has a constructor of its own
 * (`ApiInterface.hasCustomConstructor`).
 *
 * Each reader that treats the constructor of a model in its own way asks
 * this one question:
 *
 *  - The walks from the parameters (`inputTypes`, `outputTypes`,
 *    `certainOutputTypes`) do not start from it. See `parametersOf`.
 *  - `diffSnapshots` compares it only when the two snapshots record it, and
 *    it reports one change of a parameter one time (`fieldOfParameter`).
 */
export function isModelConstructor(sym: CompatSymbol, types: TypeLookup): boolean {
  return (
    sym.kind === 'constructor' &&
    Array.isArray(sym.parameters) &&
    typeof sym.ownerFqName === 'string' &&
    types.get(sym.ownerFqName)?.symbol?.kind === 'alias'
  );
}

/** The parameters of every callable and of every constructor of a class: where `inputTypes` starts. */
function parameterTypes(snapshot: CompatSnapshot, types: TypeLookup): Origin[] {
  return snapshot.symbols.flatMap((sym) => parametersOf(sym, types) ?? []);
}

/**
 * The parameter type texts of a callable or a constructor.
 *
 * The constructor of a model has none here (`isModelConstructor`). Each
 * model with a recorded constructor would be a root, and each type that the
 * fields of a model name would be a type callers build. The differ would
 * then report a required field of such a type two times: with the
 * constructor's own `parameter_requiredness_increased`, and with a
 * `field_requiredness_increased` for the model that takes it. It would also
 * weigh each retyped field of a model as a field callers supply. A snapshot
 * that records constructors would give other answers than a snapshot of the
 * same SDK written before. The constructor's own changes say what a caller
 * that builds the model must change.
 */
function parametersOf(sym: CompatSymbol, types: TypeLookup): Origin | undefined {
  if (sym.kind !== 'callable' && sym.kind !== 'constructor') return undefined;
  if (!Array.isArray(sym.parameters) || isModelConstructor(sym, types)) return undefined;
  return {
    name: sym.fqName,
    texts: sym.parameters.map((param) => param?.type?.name),
    local: sym.parameters.map((param) => param?.localNames),
  };
}

/** What `reachedFrom` may be told beside where it starts. */
interface Walk {
  /** Told every type text the walk reads, with the origin that led to it. */
  onText?: (text: string, origin: string) => void;
  /**
   * How a type text is read for the names it leads to. Every name it
   * mentions, each going the way the text's own value does (`typesTakenIn`),
   * unless given. A reader may place a name the other way
   * (`PlacedType.taken`), hand on the arguments a declared type is written
   * with (`PlacedType.arguments`) and say which names it stands with in a
   * union or an intersection (`PlacedType.beside`, `PlacedType.amid`).
   */
  read?: (text: string, options: TakenTypesOptions) => Array<TakenType & Partial<PlacedType>>;
  /**
   * Whether a member a type lists itself is that type's, and not read again
   * off the types it extends: `interface NamedPet extends Pet { name: string }`
   * hands out a `name` that is there whatever `Pet` says of its own. A
   * supertype is then reached in the part the subtype does not list.
   */
  ownMembersFirst?: boolean;
  /** Whether the walk goes on from a type through the members no field
   *  lists (`CompatSymbol.unlistedMembers`) as well. */
  unlistedMembers?: boolean;
  /**
   * Whether a name is left out that the carrier of a text lists among the
   * names the SDK declares for itself (`localNames`): a type parameter in
   * scope, an interface a module does not export. It is not the type the
   * snapshot declares under that name, whose members would be read for it.
   * A declared type written with such a name among its arguments is reached
   * without them, and one that stands beside or amid such a name stands with
   * a type that does not say which members it has.
   *
   * The list also says what a type parameter is. So with it, a text is read
   * once more for each member that an indexed access by a type parameter
   * can name (`indexedBy`).
   */
  localNames?: boolean;
  /**
   * The types of the snapshot the walk's answer is compared with, where
   * there is one. What a type stands amid holds a member there only as long
   * as it requires the member: where this snapshot lists the other type's
   * members and has that one optional or gone, the two may be left out
   * together, and the other holds nothing.
   */
  later?: TypeLookup;
  /**
   * Each name that some carrier of the snapshot lists as the SDK's own
   * (`ownNamesOf`), or `true` where one of them is no list of names. A
   * generic that the walk reads by its meaning in TypeScript
   * (`NonNullable<…>` around an indexed access) is not read so under such a
   * name: the SDK's sources declare a type of that name somewhere, and a
   * return carries no list to say which one its text means.
   */
  ownNames?: ReadonlySet<string> | true;
}

/** How one text is read on the walk, beside which way its value goes. */
interface Reading {
  /** The part of the text's value that is taken; all of it unless given. */
  part?: TypePart;
  /** Whether the text is one a type stands for that records its members. */
  membersRecorded?: boolean;
  /** The way the walk came by the text: a member of that type, what it
   *  extends, what it stands for. */
  from?: Reached;
  /** Whether the text is a member no field lists. */
  member?: boolean;
  /** Whether the text's value is the value of `from`, and stands in its company. */
  inCompany?: boolean;
  /** What the text's value stands with beside what the text says: the types
   *  the others of `from`'s company give the member the text is the type of. */
  among?: Company;
  /** The `localNames` of the symbol or parameter that carries the text. */
  local?: unknown;
}

/**
 * Whether a carrier of type texts lists `name` among the names it declares
 * for itself (`CompatSymbol.localNames`, or several of them as one:
 * `mergedLocalNames`). A value that is no list of names says the texts use
 * such names and not which, so every name is one.
 */
function listsAsLocal(localNames: unknown, name: string): boolean {
  if (localNames === undefined) return false;
  if (localNames instanceof Map) return localNames.has(name);
  if (typeof localNames !== 'object' || localNames === null || Array.isArray(localNames)) return true;
  return Object.hasOwn(localNames, name);
}

/**
 * The text a carrier of type texts lists for `name` (`CompatSymbol.localNames`,
 * or several of them as one: `mergedLocalNames`): what the name stands for,
 * which for a type parameter is the list that declares it. Undefined where
 * the carrier does not list the name or lists it with no text.
 */
function listedText(localNames: unknown, name: string): string | undefined {
  if (typeof localNames !== 'object' || localNames === null || Array.isArray(localNames)) return undefined;
  const text: unknown =
    localNames instanceof Map
      ? localNames.get(name)
      : Object.hasOwn(localNames, name)
        ? (localNames as Record<string, unknown>)[name]
        : undefined;
  return typeof text === 'string' ? text : undefined;
}

/**
 * A carrier's `localNames` as one text: the names it lists, each with its
 * text, in one order. Two carriers with the same text read a type text the
 * same way.
 */
function localNamesKey(localNames: unknown): string {
  if (typeof localNames !== 'object' || localNames === null || Array.isArray(localNames)) return 'every name';
  const entries = localNames instanceof Map ? [...localNames] : Object.entries(localNames);
  return JSON.stringify(entries.sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0)));
}

/**
 * A parameter's `localNames` less the type parameters its own signature
 * declares, which the extractor lists by the list that declares them
 * (`"<T extends string>"`; a class's is `"class <T>"`): what is left is in
 * scope for the class's other members too. A value that is no list of names
 * is kept as it is.
 */
function withoutOwnTypeParameters(localNames: unknown): unknown {
  if (typeof localNames !== 'object' || localNames === null || Array.isArray(localNames)) return localNames;
  const shared = Object.entries(localNames).filter(([, text]) => !(typeof text === 'string' && text.startsWith('<')));
  return shared.length > 0 ? new Set(shared.map(([name]) => name)) : undefined;
}

/**
 * Several `localNames` as one: every name one of them lists. Undefined where
 * none lists any, and `true` (every name) where one is no list of names.
 *
 * `shared` are the lists of a class's callables, each less the type
 * parameters its own signature declares (`withoutOwnTypeParameters`). `own`
 * are the lists of one callable's parameters, as the snapshot holds them. A
 * name keeps its text where each list of `own` that has the name gives that
 * text and no list of `shared` has the name. Each other name has no text:
 * the lists do not agree on what it stands for.
 */
function mergedLocalNames(shared: unknown[], own: unknown[]): ReadonlyMap<string, string | null> | true | undefined {
  let names: Map<string, string | null> | undefined;
  for (const list of own) {
    if (list === undefined) continue;
    if (typeof list !== 'object' || list === null || Array.isArray(list)) return true;
    names ??= new Map();
    for (const [name, text] of Object.entries(list)) {
      const agrees = typeof text === 'string' && (!names.has(name) || names.get(name) === text);
      names.set(name, agrees ? text : null);
    }
  }
  for (const list of shared) {
    if (list === undefined) continue;
    if (!(list instanceof Set)) return true;
    names ??= new Map();
    for (const name of list) names.set(name, null);
  }
  return names;
}

/**
 * How far one walk follows the arguments declared generics are written with:
 * through this many declarations one after the other, and for this many
 * instantiations in all. A type that hands itself a larger argument at every
 * step (`Nest<T> { inner: Nest<T[]> }`) never repeats one, so the walk would
 * not end on it; past either limit a generic is reached without its
 * arguments. No SDK's surface comes near them.
 */
const MAX_ARGUMENT_DEPTH = 8;
const MAX_INSTANTIATIONS = 10_000;

/**
 * The declared types reachable from `origins`, each with the parts it is
 * reached in: the walk `inputTypes`, `outputTypes` and `certainOutputTypes`
 * share (see the first for its steps). `onText` is told every type text the
 * walk reads, with the origin that led to it; `unlistedMembers` makes it go
 * on from a type through the members no field lists as well.
 *
 * A value goes one of two ways, to the SDK's callers or from them, and the
 * answer is for one: the way the origins' values go, unless an origin says
 * its own go the other (`across`). A reader that places a name the other way
 * than the text it stands in (`Walk.read`) turns the walk around there, and
 * a type reached that way is walked on, for what it may turn around again,
 * without being in the answer. The readers of `inputTypes` and `outputTypes`
 * turn nothing around, so all they reach is in theirs.
 *
 * Where a reader hands on the arguments a type is written with, and the type
 * records as many type parameters, its own texts are read with each
 * parameter standing for its argument (`withTypeArguments`). The type is then
 * walked once for each part and each list of arguments no earlier way covers.
 * Where it says what a name stands with, in a union or an intersection
 * (`Company`), a member of the type is not sure to be there as declared
 * through that way if what it stands with says otherwise, and the member's
 * type is followed only where what it stands with gives it the same one
 * (`standingIn`). The names that are the value of what an alias stands for
 * or of what a type extends are reached in the company the type itself
 * stands in, and the names that value holds (`PlacedType.nested`) are not.
 */
function reachedFrom(
  types: DeclaredTypes,
  origins: Origin[],
  {
    onText,
    read = typesTakenIn,
    ownMembersFirst = false,
    unlistedMembers = false,
    localNames = false,
    later,
    ownNames,
  }: Walk = {},
): InputTypes {
  const reachedBy = new Map<string, string>();
  const reached = new Map<string, Reached[]>();
  // The same ways, by the type, the way its values go and the arguments it
  // is written with: an earlier way covers a later one only among these.
  const reachedAlike = new Map<string, Reached[]>();
  const pending: Reached[] = [];
  let instantiationsLeft = MAX_INSTANTIATIONS;
  // A type the snapshot declares under the name of one of TypeScript's
  // wrappers is the SDK's own, and is read as any other of its types.
  const declares = (name: string): boolean => types.has(name);
  const standing = standingIn(types, later);
  const indexed = indexedBy(types, ownNames);
  // The written-out texts of origins that are read already (see `reach`).
  const writtenOutRead = new Set<string>();
  const arrive = (
    name: string,
    part: TypePart,
    callable: string,
    across: boolean,
    written?: string[],
    company: Company = ALONE,
    depth = 0,
  ): void => {
    const type = types.get(name);
    if (type === undefined) return;
    let ways = reached.get(name);
    if (ways === undefined) {
      ways = [];
      reached.set(name, ways);
    }
    // What a type stands with in a union or an intersection can only take
    // from what is read of it, so a way that reaches it alone covers one that
    // reaches it in company.
    const alike = (args: string[] | undefined): string => JSON.stringify([name, across, args ?? null]);
    const covered = (args: string[] | undefined): boolean =>
      reachedAlike
        .get(alike(args))
        ?.some(
          (earlier) =>
            covers(earlier.part, part) && (earlier.company.key === ALONE.key || earlier.company.key === company.key),
        ) === true;
    // Arguments are followed where the type says which parameter each is for.
    const parameters = written === undefined || type.symbol === undefined ? undefined : typeParametersOf(type.symbol);
    const followed =
      written !== undefined &&
      written.length > 0 &&
      parameters?.length === written.length &&
      depth <= MAX_ARGUMENT_DEPTH;
    let args = followed ? written : undefined;
    if (covered(args)) return;
    if (args !== undefined && instantiationsLeft-- <= 0) {
      args = undefined;
      if (covered(args)) return;
    }
    if (!across && !reachedBy.has(name)) reachedBy.set(name, callable);
    const next = { name, part, callable, across, arguments: args, company, depth };
    ways.push(next);
    const same = reachedAlike.get(alike(args));
    if (same === undefined) reachedAlike.set(alike(args), [next]);
    else same.push(next);
    pending.push(next);
  };
  const reach = (
    typeText: unknown,
    callable: string,
    across: boolean,
    { part = WHOLE_TYPE, membersRecorded = false, from, member = false, inCompany = false, among, local }: Reading = {},
  ): void => {
    if (typeof typeText !== 'string') return;
    // A type parameter of the type the text belongs to stands for its
    // argument, and what the text then names is one declaration further on.
    const bound = from?.arguments === undefined ? undefined : typeArgumentsOf(types.get(from.name)!, from.arguments);
    const text = bound === undefined ? typeText : withTypeArguments(typeText, bound);
    const depth = bound === undefined ? 0 : from!.depth + 1;
    onText?.(text, callable);
    // A name the text's carrier declares for itself is the SDK's own, and
    // not the type the snapshot declares under that name.
    const isLocal = (name: string): boolean => localNames && listsAsLocal(local, name);
    const listsLocalNames = localNames && local !== undefined;
    const declaresHere = listsLocalNames ? (name: string) => isLocal(name) || declares(name) : declares;
    // What the text's value stands with from outside the text: the company
    // of the type whose value it is, or what the others give the member.
    const outer = inCompany ? from!.company : (among ?? ALONE);
    const follow = (written: string): void => {
      for (const placed of read(written, { part, declares: declaresHere, membersRecorded, member })) {
        const found = listsLocalNames ? withoutLocalNames(placed, isLocal) : placed;
        if (found === undefined) continue;
        const at = found.taken === true ? !across : across;
        // That is said of the names that are the text's value (`type Same =
        // Pet`, `Pet | null`), and of none that value holds: the `name` that
        // `Pets & { name: string }` requires is the array's, and no element's
        // of `type Pets = Pet[]`.
        const itself = at === across && found.nested !== true;
        if (!itself) {
          // What the others give a member bears on what the member's own
          // value holds (`box: { value: Owner }` amid a `box: StrongBox`), and
          // is not carried there.
          if (among !== undefined && among !== ALONE) continue;
          // What the value of a type holds is the type's to hand out where
          // that is all a reader finds there.
          if (inCompany && !standing.holdsAlone(from!, found.under)) continue;
        }
        const own = companyOf(found, listsLocalNames);
        arrive(found.name, found.part, callable, at, found.arguments, itself ? withCompany(outer, own) : own, depth);
      }
    };
    follow(text);
    // An access needs a bracket, and a list to say what indexes it.
    if (!listsLocalNames || !text.includes('[')) return;
    // The text again, once for each member that an indexed access by a type
    // parameter can name (`PetEvents[K]`). A caller chooses the parameter,
    // so each of those texts is one the SDK hands out.
    const names = localNamesKey(local);
    // A text of an origin, read with nothing but its list: a second callable
    // with the same text and the same names reaches nothing the first did not.
    const ofAnOrigin = from === undefined && among === undefined && part === WHOLE_TYPE && !membersRecorded && !member;
    for (const written of indexed.writtenOut(text, local, isLocal, names)) {
      const reading = `${across}\u0000${names}\u0000${written}`;
      if (ofAnOrigin && writtenOutRead.has(reading)) continue;
      if (ofAnOrigin) writtenOutRead.add(reading);
      follow(written);
    }
  };

  for (const origin of origins) {
    const across = origin.across === true;
    origin.texts.forEach((text, i) => reach(text, origin.name, across, { local: origin.local?.[i] }));
    for (const name of origin.types ?? []) arrive(name, WHOLE_TYPE, origin.name, across);
    // Follow what this origin reaches before the next one starts, so each
    // type is credited to the first one that leads to it.
    while (pending.length > 0) {
      const way = pending.shift()!;
      const { name, part, callable, across: at } = way;
      const type = types.get(name)!;
      for (const member of type.members) {
        const key = memberName(member);
        // A member's type is the type's own to say only where it stands
        // alone: in company it stands with what the others give the member.
        const among = keepsMember(part, key) ? standing.aroundMember(way, key) : undefined;
        if (among !== undefined)
          reach(member.typeRef?.name, callable, at, { from: way, among, local: member.localNames });
      }
      // What a type inherits and what an alias stands for is the type itself,
      // in the company it stands in.
      const inherited = ownMembersFirst ? without(part, type.members.map(memberName)) : part;
      const local = type.symbol?.localNames;
      for (const entry of supertypeEntries(type)) {
        reach(entry, callable, at, { part: inherited, from: way, inCompany: true, local });
      }
      // An alias that records its members has just been followed through
      // the ones the part keeps: the object type its text writes in place
      // holds the same members, the ones the part leaves out included.
      reach(type.symbol?.aliasOf, callable, at, {
        part,
        membersRecorded: isObjectAlias(type),
        from: way,
        inCompany: true,
        local,
      });
      // A member no field lists is the type's to hand out wherever a reader
      // knows it holds the type: an index signature holds its type under
      // every key the types it stands amid do not name.
      if (unlistedMembers && standing.isKnown(way)) {
        for (const text of unlistedMemberTexts(type))
          reach(text, callable, at, { part, from: way, member: true, local });
      }
    }
  }

  const through = (member: CompatSymbol, required: boolean): string | undefined => {
    const ways = typeof member.ownerFqName === 'string' ? reached.get(member.ownerFqName) : undefined;
    const name = memberName(member);
    return ways?.find(
      (way) =>
        !way.across &&
        keepsMember(way.part, name) &&
        !(required && (way.part.optional || !standing.countsOn(way, name))),
    )?.callable;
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
  /** Whether a value of the type goes the other way here than the values
   *  the walk answers for. */
  across: boolean;
  /** The arguments the type is written with here, one for each of its type
   *  parameters; undefined where it is reached without any to follow. */
  arguments: string[] | undefined;
  /** What it stands with here, in a union or an intersection. */
  company: Company;
  /** How many declarations its arguments were followed through to get here. */
  depth: number;
}

/** What a type stands with where a text names it (`PlacedType.beside`,
 *  `PlacedType.amid`). */
interface Company {
  /** The other members of the union it stands in. */
  beside: Alternatives;
  /** The other members of the intersection it stands in. */
  amid: Pick<Alternatives, 'types' | 'written'>;
  /** Whether the carrier of the text that says so lists names the SDK
   *  declares for itself: a name an object type of the company writes may
   *  then be one of them, and no type of the snapshot. */
  local: boolean;
  /** All of it as one text, to tell two ways a type is reached apart by. */
  key: string;
}

/**
 * A name as its reader placed it, less what the names its text's carrier
 * declares for itself (`isLocal`) say nothing of: undefined where the name
 * is one of them, or stands amid one (an intersection with a member that
 * does not say which members it has is not read). Beside one it stands
 * beside a type that does not say, and written with one among its arguments
 * it is reached without them.
 */
function withoutLocalNames<Found extends TakenType & Partial<PlacedType>>(
  found: Found,
  isLocal: (name: string) => boolean,
): Found | undefined {
  if (isLocal(found.name)) return undefined;
  if (found.amid?.types.some((other) => isLocal(other.name))) return undefined;
  const beside = found.beside;
  const local = (other: TakenType): boolean => isLocal(other.name);
  // An intersection with a local operand does not say which members it has.
  const jointLocal = (group: Alternatives['joint'][number]): boolean => group.types.some(local);
  const besideLocal = beside !== undefined && (beside.types.some(local) || beside.joint.some(jointLocal));
  const argumentsLocal = found.arguments?.some((argument) => identifiersIn(argument).some(isLocal)) === true;
  if (!besideLocal && !argumentsLocal) return found;
  return {
    ...found,
    ...(argumentsLocal ? { arguments: undefined } : {}),
    ...(besideLocal
      ? {
          beside: {
            ...beside!,
            types: beside!.types.filter((other) => !local(other)),
            joint: beside!.joint.filter((group) => !jointLocal(group)),
            opaque: true,
          },
        }
      : {}),
  };
}

/** A type that stands with nothing. */
const ALONE: Company = {
  beside: { types: [], written: [], joint: [], opaque: false, held: false },
  amid: { types: [], written: [] },
  local: false,
  key: '',
};

/** What a name stands with, as its reader placed it; `local` says whether
 *  the text's carrier lists names the SDK declares for itself. */
function companyOf(found: Partial<PlacedType>, local = false): Company {
  if (found.beside === undefined && found.amid === undefined) return ALONE;
  return companyWith(found.beside ?? ALONE.beside, found.amid ?? ALONE.amid, local);
}

/** Two companies as one: what a type an alias stands for, or one a type
 *  extends, stands with is what the alias or the subtype does, and what its
 *  own text adds. */
function withCompany(one: Company, other: Company): Company {
  if (one === ALONE) return other;
  if (other === ALONE) return one;
  return companyWith(
    {
      types: [...one.beside.types, ...other.beside.types],
      written: [...one.beside.written, ...other.beside.written],
      joint: [...one.beside.joint, ...other.beside.joint],
      opaque: one.beside.opaque || other.beside.opaque,
      held: one.beside.held || other.beside.held,
    },
    { types: [...one.amid.types, ...other.amid.types], written: [...one.amid.written, ...other.amid.written] },
    one.local || other.local,
  );
}

function companyWith(beside: Alternatives, amid: Company['amid'], local = false): Company {
  const names = (list: TakenType[]): string[] => list.map(partKey).sort();
  const members = (list: WrittenMembers[]): string[] => list.map((written) => JSON.stringify([...written])).sort();
  const key = JSON.stringify([
    names(beside.types),
    members(beside.written),
    beside.joint.map((group) => JSON.stringify([names(group.types), members(group.written)])).sort(),
    beside.opaque,
    beside.held,
    names(amid.types),
    members(amid.written),
    local,
  ]);
  return { beside, amid, local, key };
}

/**
 * What a reader can count on of a type that is handed out in company: beside
 * the other members of a union, amid the other members of an intersection.
 *
 * Alone, a type hands out each member as it declares it. In company it does
 * so only where nothing it stands with says otherwise:
 *
 *  - **Beside** another member of a union, the reader holds one or the
 *    other. If it can tell the two apart, it reads the type as if alone:
 *    by a member the type lists and the other has none of the name of
 *    (`'id' in value`), or by a member both require with no literal in
 *    common (`value.kind === 'cat'`). A class and an enum are told apart by
 *    what they are. If it cannot, a member is as declared only where the
 *    other has one of that name, required and of the same type text:
 *    `Pet | Partial<Pet>`, `Pet | { id?: string; name?: string }` and
 *    `Pet | Other` with `Other { name: string | undefined }` all hand out a
 *    `name` a reader allows to be missing whatever `Pet` says.
 *    An intersection beside the type is one alternative. It has the members
 *    of all its operands (`together`). A member is required if one operand
 *    requires it. It is optional only if each operand that has it lets it be
 *    left out. So `Pet | (Named & Tagged)`, with `Named { name?: string }`
 *    and `Tagged { id?: string }`, hands out a `name` that can be absent.
 *    The type texts of the operands do not change that. The member is as
 *    declared there if one operand requires it and gives it the type's own
 *    text: only that operand makes the value one of that type.
 *  - **Amid** another member of an intersection, a member is there as
 *    declared unless the other requires one of that name (`Pet & { name:
 *    string }`). The other holds it there only as long as it requires it:
 *    where `later` lists the other type's members and has that one optional
 *    or gone, the two may be left out together (`Pet & Named`, with both
 *    `name`s made optional), and the type's own is counted on. A type amid
 *    itself, whole or in part, adds nothing.
 *  - The **type of a member** stands with what the others give a member of
 *    that name (`aroundMember`): amid `{ owner: { name: string } }` a
 *    `Pet.owner` is an `Owner` amid `{ name: string }`, and beside a `Draft`
 *    a reader does not tell from the `Pet` it is an `Owner` beside what
 *    `Draft.owner` is. So the same is asked of the member's type in turn.
 *  - Where one of them **does not say** which members it has (a type whose
 *    members the snapshot does not record whole, a type the SDK does not
 *    declare, a `Record`), nothing is counted on and no member is followed.
 */
function standingIn(types: DeclaredTypes, later?: TypeLookup) {
  /** A member one of the others has: its type text, and the `localNames`
   *  of what carries that text (`true`, every name, where it is not known).
   *  A member of an intersection can have more than one text. `others` holds
   *  the texts that are not `type`: the type of the member is then the
   *  intersection of all these texts. `sure` holds the texts of the operands
   *  that require the member. */
  type Member = { type: string; optional: boolean; local?: unknown; others?: string[]; sure?: string[] };
  // Each type text that an alternative gives a member.
  const textsOf = (member: Member): string[] => [member.type, ...(member.others ?? [])];
  // The type texts under which an alternative requires a member. A text of
  // an operand that lets the member be left out is not one of them: an
  // optional `name?: string` is a `string` or `undefined`.
  const sureTextsOf = (member: Member): string[] => member.sure ?? (member.optional ? [] : [member.type]);
  type Members = ReadonlyMap<string, Member>;
  type Standing = { unknown: boolean; mine: Members; beside: Members[]; amid: Members[] };
  // The members a value of a type has, where the snapshot records them all
  // (`recordedMembers`), asked once for each type.
  const recorded = new Map<string, ReturnType<typeof recordedMembers>>();
  const recordedOf = (name: string): ReturnType<typeof recordedMembers> => {
    if (!recorded.has(name)) recorded.set(name, recordedMembers(types, name));
    return recorded.get(name);
  };
  // The members of a declared type in the part it stands in.
  const membersOf = ({ name, part }: TakenType): Map<string, Member> | undefined => {
    // A type's members are told by their texts, and a generic's name its
    // parameters where the arguments it is written with here would stand.
    const symbol = types.get(name)?.symbol;
    if (symbol !== undefined && (typeParametersOf(symbol)?.length ?? 0) > 0) return undefined;
    const members = recordedOf(name);
    if (members === undefined) return undefined;
    const kept = new Map<string, Member>();
    for (const [key, member] of members) {
      if (!keepsMember(part, key)) continue;
      kept.set(key, { type: member.type, optional: member.optional || part.optional, local: member.localNames });
    }
    return kept;
  };
  // The same as long as the type requires them: a member the later snapshot
  // lists as optional, or no longer lists, is not one the type holds there.
  const stillRequired = (members: Map<string, Member>, name: string): Members => {
    const after = later === undefined ? undefined : listedMembers(later, name);
    if (after === undefined) return members;
    for (const [key, member] of members) {
      if (!member.optional && after.get(key)?.optional !== false) members.set(key, { ...member, optional: true });
    }
    return members;
  };
  // The members of an object type written in place; each may name a type the
  // SDK declares for itself where the text's carrier lists any.
  const writtenIn = (written: WrittenMembers, local: boolean): Members =>
    local ? new Map([...written].map(([key, member]) => [key, { ...member, local: true }])) : written;
  // The members a type lists itself, in the part it is reached in: whatever
  // else a value of it may carry, it carries these.
  const listed = (way: Reached): Members => {
    const members = new Map<string, Member>();
    for (const member of types.get(way.name)?.members ?? []) {
      const key = memberName(member);
      const text = typeof member.resolvedType === 'string' ? member.resolvedType : member.typeRef?.name;
      if (!keepsMember(way.part, key) || typeof text !== 'string' || members.has(key)) continue;
      // A member whose optionality is not recorded is not one to tell by.
      members.set(key, { type: text, optional: member.optional !== false || way.part.optional });
    }
    return members;
  };
  const toldApart = (mine: Members, theirs: Members): boolean => {
    for (const [key, member] of mine) {
      const twin = theirs.get(key);
      if (twin === undefined) return true;
      // The value of the member agrees with each text that the other gives
      // it. One text with no literal in common is sufficient.
      const required = !member.optional && !twin.optional;
      if (required && textsOf(twin).some((text) => shareNoLiteral(member.type, text))) return true;
    }
    return false;
  };
  // The members of an intersection: each member of each operand. A member is
  // required if one operand requires it. It is optional only if each operand
  // that has it lets it be left out. The type texts of the operands do not
  // change that: they are all kept, with those of the operands that require
  // the member apart. Undefined if one operand does not say which members it
  // has.
  const together = (operands: (Members | undefined)[]): Members | undefined => {
    const all = new Map<string, Member>();
    for (const members of operands) {
      if (members === undefined) return undefined;
      for (const [key, member] of members) {
        const other = all.get(key);
        if (other === undefined) all.set(key, member);
        else {
          const others = [...new Set([...textsOf(other), ...textsOf(member)])].filter((text) => text !== other.type);
          all.set(key, {
            type: other.type,
            optional: other.optional && member.optional,
            local: other.local ?? member.local,
            ...(others.length > 0 ? { others } : {}),
            sure: [...new Set([...sureTextsOf(other), ...sureTextsOf(member)])],
          });
        }
      }
    }
    return all;
  };
  // What a way stands with, read once: the members of each other member of
  // the union the reader cannot tell the type from, the members of each
  // other member of the intersection, and whether one of them does not say.
  const read = new Map<Reached, Standing>();
  const of = (way: Reached): Standing => {
    let answer = read.get(way);
    if (answer !== undefined) return answer;
    const { beside, amid, local } = way.company;
    const mine = listed(way);
    answer = {
      // Beside a value that is told from an object by its kind (an array, a
      // function), the type is known only where the snapshot shows it to be
      // an object of named members and nothing else: an interface that
      // extends `Array<Pet>` is an array among arrays.
      unknown: beside.opaque || (beside.held && recordedOf(way.name) === undefined),
      mine,
      beside: [],
      amid: amid.written.map((written) => writtenIn(written, local)),
    };
    for (const other of beside.types) {
      const kind = types.get(other.name)?.symbol?.kind;
      if (kind === 'service_accessor' || kind === 'enum') continue;
      const theirs = membersOf(other);
      if (theirs === undefined) answer.unknown = true;
      else if (!toldApart(mine, theirs)) answer.beside.push(theirs);
    }
    for (const written of beside.written) {
      if (!toldApart(mine, written)) answer.beside.push(writtenIn(written, local));
    }
    // An intersection is one alternative with the members of all its
    // operands: `Named & Tagged` has a `name` and an `id`, so no single
    // operand tells a `Pet` from it.
    for (const group of beside.joint) {
      const theirs = together([
        ...group.types.map(membersOf),
        ...group.written.map((written) => writtenIn(written, local)),
      ]);
      if (theirs === undefined) answer.unknown = true;
      else if (!toldApart(mine, theirs)) answer.beside.push(theirs);
    }
    for (const other of amid.types) {
      // The type again, whole or in part, requires nothing the type does
      // not, unless it is a generic that may be written with other arguments.
      if (other.name === way.name && way.arguments === undefined && membersOf(other) !== undefined) continue;
      const theirs = membersOf(other);
      if (theirs === undefined) answer.unknown = true;
      else answer.amid.push(stillRequired(theirs, other.name));
    }
    read.set(way, answer);
    return answer;
  };
  // What the others give a member of `name`, where it is not the type's own
  // text: an object type written in place by its members, a declared type by
  // its name. Undefined where one of them gives it anything else (a union,
  // an array, a generic), or a text whose names may be the SDK's own.
  const given = (
    theirs: Members[],
    name: string,
    text: string | undefined,
  ): Pick<Alternatives, 'types' | 'written'> | undefined => {
    const declared: TakenType[] = [];
    const written: WrittenMembers[] = [];
    for (const members of theirs) {
      const twin = members.get(name);
      if (twin === undefined) continue;
      // An intersection whose operands give the member different types.
      if (twin.others !== undefined) return undefined;
      if (twin.type === text) continue;
      const inPlace = twin.local === undefined ? objectTypeMembers(twin.type) : undefined;
      if (inPlace !== undefined) written.push(inPlace);
      else if (types.has(twin.type) && !listsAsLocal(twin.local, twin.type)) {
        declared.push({ name: twin.type, part: WHOLE_TYPE });
      } else return undefined;
    }
    return { types: declared, written };
  };
  return {
    /** Whether a reader knows it holds the type, for what a value of it
     *  holds beside its named members: every type it stands beside is one a
     *  member tells it from, none of them holds values itself (an array is
     *  not told from an alias of an array), and every type it stands with
     *  says which members it has. */
    isKnown: (way: Reached): boolean => {
      if (way.company === ALONE) return true;
      const { unknown, beside } = of(way);
      return !unknown && beside.length === 0 && !way.company.beside.held;
    },
    /**
     * Whether what a value of the type holds beside its named members (what
     * the text it stands for holds, or the types it extends) is all a reader
     * finds there: a reader knows it holds the type, and nothing the type
     * stands amid says more of it. An object of named members says nothing
     * of what an array, a promise or a function holds but under a numbered
     * key, and of what an object type written in place holds under the
     * member `under` where it has a member of that name itself.
     */
    holdsAlone: (way: Reached, under: string | true | undefined): boolean => {
      if (way.company === ALONE) return true;
      const { unknown, beside, amid } = of(way);
      if (unknown || beside.length > 0 || way.company.beside.held) return false;
      if (under === true) return amid.length === 0;
      return amid.every((theirs) =>
        under === undefined ? ![...theirs.keys()].some((key) => /^\d+$/.test(key)) : !theirs.has(under),
      );
    },
    /** Whether a reader finds the member there whenever the type declares it
     *  required. */
    countsOn: (way: Reached, name: string): boolean => {
      if (way.company === ALONE) return true;
      const { unknown, mine, beside, amid } = of(way);
      const text = mine.get(name)?.type;
      return (
        !unknown &&
        beside.every((theirs) => {
          const twin = theirs.get(name);
          // The alternative must require the member under the type's own
          // text. In an intersection, one operand must do both: only that
          // operand makes the value one of that type, and never `undefined`.
          return twin === undefined || (text !== undefined && sureTextsOf(twin).includes(text));
        }) &&
        amid.every((theirs) => theirs.get(name)?.optional !== false)
      );
    },
    /**
     * What the type of a member stands with where a reader finds the member
     * through this way: nothing where the type stands alone, or the others
     * have no member of that name or give it the same type text; otherwise
     * what they give it, beside or amid which the member's own type then
     * stands. Undefined where that cannot be said, and the member is then
     * not followed.
     */
    aroundMember: (way: Reached, name: string): Company | undefined => {
      if (way.company === ALONE) return ALONE;
      const { unknown, mine, beside, amid } = of(way);
      if (unknown) return undefined;
      const text = mine.get(name)?.type;
      const besideThem = given(beside, name, text);
      const amidThem = given(amid, name, text);
      if (besideThem === undefined || amidThem === undefined) return undefined;
      const others = [besideThem.types, besideThem.written, amidThem.types, amidThem.written];
      return others.every((list) => list.length === 0)
        ? ALONE
        : companyWith({ ...besideThem, joint: [], opaque: false, held: false }, amidThem);
    },
  };
}

/**
 * What an indexed access by a type parameter hands out (`PetEvents[K]`), as
 * far as the snapshot shows it.
 *
 * A caller of a callable chooses its type parameters. With
 * `on<K extends keyof PetEvents>(event: K, listener: (payload: PetEvents[K]) => void)`,
 * a caller that passes `'created'` is handed the type of `PetEvents.created`.
 * So the access stands for the type of each member that `K` can name, one
 * member at a time. `writtenOut` gives the text once for each such member,
 * with the member's type in place of the access. That text is the one the
 * type checker prints for the literal key (`PetEvents['created']` is printed
 * as `Pet`), so the walk reads it by the rules it has.
 *
 * An access is written out only where the snapshot gives a definite set of
 * members. Each condition that fails leaves the access as it is, and a text
 * with an access in it places no name there:
 *
 *  - The carrier of the text lists `K` with the text of one type-parameter
 *    list that a signature declares for itself (`"<K extends keyof PetEvents>"`,
 *    see `typeParameterConstraint`). A type parameter of a class is chosen
 *    where the object is made, not call by call. A return has no list of its
 *    own: it is read under the lists of the callable's parameters
 *    (`mergedLocalNames`), so a `K` that no parameter uses has no constraint.
 *  - The constraint gives keys (`constrainedKeys`): string literals, or
 *    `keyof Y` for all keys of `Y`, or the string keys of `Y`. A name alone
 *    is followed where the snapshot records an alias under it by name only
 *    (`type EventName = keyof PetEvents`, `type Events = PetEvents`). The
 *    list is source text and the access is the checker's text, so the two
 *    can name one type differently.
 *  - The indexed type `X` is not a name the carrier lists as the SDK's own,
 *    takes no type arguments, and has a member list (`listedMembers`). A
 *    class does not record which of its properties are optional.
 *  - A literal key names a member that `X` lists. `keyof X` names each member
 *    that `X` lists and the type of each index signature of `X`
 *    (`[key: string]: Pet`). `keyof Y` for another type names the members of
 *    `Y`, where the snapshot records them all and `X` lists each of them.
 *    With string keys only, a member whose name can be the name of a number
 *    or of a symbol is left out (`isStringKey`), and so is an index signature
 *    whose key is no string and no pattern of strings.
 *
 * A generic around the access that the type checker resolves once the key is
 * known is written as what it comes to (`resolvedWrappers`):
 * `NonNullable<PetEvents[K]>` as `Pet`, `Promise<Awaited<PetEvents[K]>>` as
 * `Promise<Pet>`. The literal key records those texts.
 *
 * An optional member is written with `| undefined`, as the checker prints it
 * for a literal key. A member whose text uses a name the SDK declares for
 * itself (`localNames`) is left out: the text would be read under the names
 * of another carrier.
 */
function indexedBy(types: DeclaredTypes, ownNames: ReadonlySet<string> | true = new Set()) {
  const declares = (name: string): boolean => types.has(name);
  const noLocalName = (): boolean => false;
  // A type that takes no type arguments. The texts of its members name no
  // type parameter of its own.
  const takesNoArguments = (name: string): boolean => {
    const symbol = types.get(name)?.symbol;
    return symbol !== undefined && typeParametersOf(symbol)?.length === 0;
  };
  // The members a type lists, asked once for each type.
  const listed = new Map<string, ReturnType<typeof listedMembers>>();
  const listedOf = (name: string): ReturnType<typeof listedMembers> => {
    if (!listed.has(name)) listed.set(name, takesNoArguments(name) ? listedMembers(types, name) : undefined);
    return listed.get(name);
  };
  // The text of an alias the snapshot records by name only, where that text
  // uses no name the SDK declares for itself.
  const aliasText = (name: string): string | undefined => {
    const type = types.get(name);
    if (!isRecordedByNameOnly(type) || !takesNoArguments(name)) return undefined;
    const { aliasOf, localNames } = type!.symbol!;
    return localNames === undefined && typeof aliasOf === 'string' ? aliasOf : undefined;
  };
  // The declared type a name stands for: the type of that name, or the type
  // an alias of it names (`type Events = PetEvents`). Each alias is read
  // once, so a cycle ends.
  const typeNamed = (name: string): string | undefined => {
    const seen = new Set<string>();
    let current: string | undefined = name;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const type = types.get(current);
      if (type === undefined) return undefined;
      if (!isRecordedByNameOnly(type)) return current;
      const text = aliasText(current);
      current = text === undefined ? undefined : supertypeName(text);
    }
    return undefined;
  };
  type Selected = { keys: ReadonlySet<string> } | { every: string; strings: boolean };
  // The keys a constraint selects. `seen` holds the aliases that are read
  // already, so two aliases that name each other end.
  const selected = (
    constrained: ConstrainedKeys | undefined,
    isLocal: (name: string) => boolean,
    seen: Set<string>,
  ): Selected | undefined => {
    if (constrained === undefined) return undefined;
    if ('keys' in constrained) return constrained;
    if ('keyof' in constrained) {
      const type = isLocal(constrained.keyof) ? undefined : typeNamed(constrained.keyof);
      return type === undefined ? undefined : { every: type, strings: constrained.strings };
    }
    if (isLocal(constrained.name) || seen.has(constrained.name)) return undefined;
    seen.add(constrained.name);
    const text = aliasText(constrained.name);
    // The text of an alias is the snapshot's own. It uses no local name.
    return text === undefined ? undefined : selected(constrainedKeys(text, declares), noLocalName, seen);
  };
  // Whether a member's name is the name of a string key for sure.
  //
  // The snapshot records a member by the name the type checker gives it: the
  // string, or the number as JavaScript prints it (`1000` for `1e3`, `-1` for
  // `[-1]`). For a symbol it records the key in brackets (`[Symbol.iterator]`,
  // `[tag]`). A snapshot of an older extractor has `__@name@id` there, and so
  // have two members of one type with the same name in brackets. The name of
  // a number does not say whether the source wrote `'404'` or `404`, so a
  // name that is a number is left out. For an interface the extractor also
  // records a name as the source writes it, where that is another text: a
  // string literal in its quotes (`'2fa.created'`), a number in another form
  // (`1e3`), a computed name that no symbol keys (`[-1]`). A quoted name is a
  // string key. A name in brackets and a name that reads as a numeric literal
  // can be a number or a symbol, and are left out. An alias that extends no
  // type records the checker's names only (`checkerNames`), and no member
  // that a symbol keys.
  const isStringKey = (name: string, checkerNames: boolean): boolean => {
    const quote = name[0];
    if (name.length > 1 && (quote === '"' || quote === "'") && name.endsWith(quote)) return true;
    // `Infinity` and `NaN` are names like any other: no member has a number
    // that is not finite for its key.
    const number = Number(name);
    if (name.startsWith('__@') || (Number.isFinite(number) && String(number) === name)) return false;
    return checkerNames || !(name.startsWith('[') || NUMERIC_LITERAL.test(name));
  };
  const signaturesOf = (name: string): { key: string; type: string }[] => {
    const type = types.get(name);
    if (type?.symbol?.localNames !== undefined) return [];
    return unlistedMemberTexts(type).flatMap((text) => (typeof text === 'string' ? (indexSignature(text) ?? []) : []));
  };
  // The type text of each member that `type[index]` can name, by a key that
  // tells the members apart. Undefined where the snapshot does not say.
  const handedOut = (
    type: string,
    index: string,
    local: unknown,
    isLocal: (name: string) => boolean,
  ): ReadonlyMap<string, string> | undefined => {
    const list = listedText(local, index);
    const constraint = list === undefined ? undefined : typeParameterConstraint(list, index);
    if (constraint === undefined || isLocal(type)) return undefined;
    const members = listedOf(type);
    // The constraint is source text of the carrier. A name the carrier lists
    // is the SDK's own there as well: a module's own `Extract` is not
    // TypeScript's.
    const declaresHere = (name: string): boolean => isLocal(name) || declares(name);
    const keys =
      members === undefined ? undefined : selected(constrainedKeys(constraint, declaresHere), isLocal, new Set());
    if (members === undefined || keys === undefined) return undefined;
    const ofItself = 'every' in keys && keys.every === type;
    const stringsOnly = 'every' in keys && keys.strings;
    // The keys of another type are its members where the snapshot records
    // them all: an index signature would add keys that have no name.
    const others =
      'every' in keys && !ofItself && takesNoArguments(keys.every) ? recordedMembers(types, keys.every) : undefined;
    const names = 'keys' in keys ? keys.keys : ofItself ? members.keys() : others?.keys();
    if (names === undefined) return undefined;
    const handed = new Map<string, string>();
    // An alias records its members by the checker's names only: the
    // extractor reads them off the resolved members and off no declaration.
    // An alias that extends a type can have that type's record of a member
    // beside its own, so only an alias that extends nothing is read so.
    const keyed = 'every' in keys ? types.get(keys.every) : undefined;
    const checkerNames = isObjectAlias(keyed) && supertypeEntries(keyed).length === 0;
    for (const name of names) {
      if (stringsOnly && !isStringKey(name, checkerNames)) continue;
      const member = members.get(name);
      // A key the type does not list: what the access is there is not known.
      if (member === undefined) return undefined;
      if (member.localNames !== undefined) continue;
      // The `|` of an optional member is not the `|` of what its type is:
      // `created?: () => Pet` is `(() => Pet) | undefined`.
      const type = /^[\w$.]+$/.test(member.type) ? member.type : `(${member.type})`;
      handed.set(name, member.optional ? `${type} | undefined` : member.type);
    }
    if (ofItself) {
      for (const signature of signaturesOf(type)) {
        // The keys are strings, or a pattern of strings: a template literal.
        const overStrings = signature.key === 'string' || signature.key.startsWith('`');
        if (!stringsOnly || overStrings) handed.set(`[${signature.key}]`, signature.type);
      }
    }
    return handed;
  };
  // The generics around an access that the type checker resolves once the
  // key is known, each by its name with what it comes to for its arguments.
  // The checker prints `NonNullable<PetEvents['created']>` as `Pet`, and the
  // written-out text has to be that text.
  //
  //  - `NonNullable<T>` is `T` without `null` and `undefined`, and
  //    `Exclude<T, undefined>` is `T` without the ones it names.
  //  - `Awaited<T>` is `T` with each promise taken for what it settles to,
  //    where each other member is known to have no `then` (`isNoThenable`).
  //
  // A name the snapshot declares is the SDK's own and is not one of them. So
  // is a name that a carrier lists: the carrier of the text, or any other
  // one of the snapshot (`ownNames`). The extractor lists a name by what the
  // SDK's sources declare under it, wherever they do, and a return carries no
  // list of its own. Any other generic the checker resolves so stays around
  // the written-out text, and no type is placed under it (`Extract<…>`,
  // `Exclude<…>` of a type).
  const isOwnSomewhere = (name: string): boolean => ownNames === true || ownNames.has(name);
  const resolvedWrappers = (
    isLocal: (name: string) => boolean,
  ): ReadonlyMap<string, (args: string[]) => string | undefined> => {
    const declaresHere = (name: string): boolean => isLocal(name) || declares(name) || isOwnSomewhere(name);
    // A member of a union that has no `then` for sure: an object type
    // written in place, or a declared type that lists its members, with no
    // member of that name. A class, an alias the snapshot records by name
    // only and a type it does not declare can have one.
    const isNoThenable = (member: string): boolean => {
      const written = objectTypeMembers(member);
      if (written !== undefined) return !written.has('then');
      const generic = member.endsWith('>') ? singleArgumentGeneric(member)?.generic : undefined;
      const name = generic ?? member;
      if (!/^[A-Za-z_$][\w$]*$/.test(name) || isLocal(name)) return false;
      const members = listedMembers(types, name);
      return members !== undefined && !members.has('then');
    };
    const wrappers: [string, (args: string[]) => string | undefined][] = [
      ['NonNullable', (args) => (args.length === 1 ? withoutUnionMembers(args[0], ABSENT) : undefined)],
      [
        'Exclude',
        (args) => {
          const taken = args.length === 2 ? unionMembers(args[1]) : undefined;
          const absentOnly = taken !== undefined && taken.every((member) => ABSENT.has(member));
          return absentOnly ? withoutUnionMembers(args[0], new Set(taken)) : undefined;
        },
      ],
      ['Awaited', (args) => (args.length === 1 ? awaitedType(args[0], isNoThenable, declaresHere) : undefined)],
    ];
    return new Map(wrappers.filter(([name]) => !declaresHere(name)));
  };
  // The answers of `writtenOut`, by the list and the text.
  const writtenOutOf = new Map<string, readonly string[]>();
  return {
    /**
     * `text` once for each member that a type parameter can name in an
     * indexed access of the text, with the member's type in place of each
     * access by that parameter. `local` is the `localNames` of the text's
     * carrier, `isLocal` says whether it lists a name, and `names` is the
     * list as one text (`localNamesKey`): the answer for a text under a list
     * is found once. One type parameter is written out at a time: an access
     * by another one stays as it is, and the reader takes it for a type that
     * does not say which members it has.
     */
    writtenOut: (
      text: string,
      local: unknown,
      isLocal: (name: string) => boolean,
      names: string,
    ): readonly string[] => {
      const asked = `${names}\u0000${text}`;
      const known = writtenOutOf.get(asked);
      if (known !== undefined) return known;
      const answers = new Map<string, ReadonlyMap<string, string> | undefined>();
      const handed = (type: string, index: string): ReadonlyMap<string, string> | undefined => {
        const access = `${type}[${index}]`;
        if (!answers.has(access)) answers.set(access, handedOut(type, index, local, isLocal));
        return answers.get(access);
      };
      // Each type parameter with the keys a caller can choose for it.
      const choices = new Map<string, Set<string>>();
      withIndexedAccesses(text, (type, index) => {
        const keys = handed(type, index);
        if (keys !== undefined) {
          const chosen = choices.get(index) ?? new Set<string>();
          for (const key of keys.keys()) chosen.add(key);
          choices.set(index, chosen);
        }
        return undefined;
      });
      const written = new Set<string>();
      const wrappers = choices.size > 0 ? resolvedWrappers(isLocal) : undefined;
      for (const [index, keys] of choices) {
        for (const key of keys) {
          const write = (type: string, other: string): string | undefined =>
            other === index ? handed(type, index)?.get(key) : undefined;
          written.add(withIndexedAccesses(text, write, wrappers));
        }
      }
      written.delete(text);
      const texts = [...written];
      writtenOutOf.set(asked, texts);
      return texts;
    },
  };
}

/** The members of a union that stand for no value in TypeScript. */
const ABSENT: ReadonlySet<string> = new Set(['null', 'undefined']);

/** A numeric literal as a source writes one, in any form: `404`, `1e3`,
 *  `1_000`, `.5`, `0x10`. */
const NUMERIC_LITERAL =
  /^(?:0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)$/;

/** A literal as a type text writes one: a string in quotes, a number, a boolean. */
const LITERAL = /^(?:"[^"]*"|'[^']*'|-?\d+(?:\.\d+)?|true|false)$/;

/** Whether two type texts are each a literal or a union of literals, with
 *  none in common: a value of the one is then never a value of the other. */
function shareNoLiteral(one: string, other: string): boolean {
  const first = unionMembers(one);
  const second = unionMembers(other);
  if (first === undefined || second === undefined) return false;
  if (![...first, ...second].every((member) => LITERAL.test(member))) return false;
  const quoteless = (member: string): string => (member.startsWith("'") ? `"${member.slice(1, -1)}"` : member);
  const held = new Set(first.map(quoteless));
  return !second.some((member) => held.has(quoteless(member)));
}

/** Each type parameter of a declared type with the argument it stands for,
 *  where the type is reached with as many as it records. */
function typeArgumentsOf(type: DeclaredType, args: string[]): ReadonlyMap<string, string> {
  const parameters = (type.symbol && typeParametersOf(type.symbol)) ?? [];
  return new Map(parameters.map((parameter, i) => [parameter, args[i]]));
}

/** A name and the part of the type it is taken in, as one text. */
function partKey({ name, part }: TakenType): string {
  return `${name} ${part.only ? 'only' : 'less'} ${[...part.keys].sort().join(',')}${part.optional ? ' optional' : ''}`;
}

/** A part less the members of these names: what is left of it once another
 *  type has said what they are. */
function without(part: TypePart, members: string[]): TypePart {
  if (members.length === 0) return part;
  if (part.only) return { ...part, keys: new Set([...part.keys].filter((key) => !members.includes(key))) };
  return { ...part, keys: new Set([...part.keys, ...members]) };
}

/** Whether a part takes every member another does, and requires every member
 *  the other requires: reaching a type in `part` then adds nothing to having
 *  reached it in `earlier`. A type reached whole is more than its members
 *  (an alias may stand for a function or an array, which has none), so only
 *  having reached it whole covers that. */
function covers(earlier: TypePart, part: TypePart): boolean {
  if (part === WHOLE_TYPE && earlier !== WHOLE_TYPE) return false;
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
 * (a PHP class's declared property, a Python class that extends a different
 * `TypedDict` class, a snapshot written before the key), a type that extends
 * an instantiation or a type the snapshot does not declare.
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
