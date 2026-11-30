/**
 * Whether a parameter's new type accepts every value of its old one.
 *
 * A callable whose parameter was retyped still takes every argument callers
 * pass today when the new type accepts each value of the old one, and then
 * no call site stops compiling. `acceptsEveryValue` is the one place that
 * answers, from the two type texts and what each snapshot records about the
 * types they name. Two rules find it, and the policy says which is asked
 * (`CompatPolicyHints.parameterTypesAreStructural`):
 *
 *  - **Declared.** The old type declares, directly or through a chain, that
 *    it extends the new one: the parameter was widened to a supertype. Asked
 *    where a value is accepted by the type it was declared as (a class).
 *  - **By shape.** The new type keeps every member of the old one. For a
 *    union those are the types it joins; for an object type, its fields,
 *    none of which the new type may newly require. Asked where a value is
 *    accepted by its shape and may be written in place as an object literal
 *    (TypeScript).
 *
 * This is the reverse of the question a field or a return is asked. A value
 * callers read may be retyped to a subtype (`declaresSupertype(new, old)`):
 * what they get is still what they expected. A value callers pass may be
 * retyped to a supertype, or to a shape that takes more: what they give is
 * still taken.
 *
 * Where a snapshot does not say, the answer is no. A policy that does not
 * state the hint, a type the snapshot does not declare, a type whose members
 * it does not record whole, a field of unknown optionality, a type text the
 * extractor cut short, a name the two snapshots declare without recording
 * enough to tell the declarations alike and a name the SDK declares that
 * neither records (`localNames`: a type parameter, a type it does not
 * export) without the same text for it in both all leave the retype as it
 * was reported.
 *
 * A field of a type callers build is a value they pass one level down, and
 * `takesSuppliedValues` asks of its retype what this asks of a parameter's,
 * before the differ credits the retype for what a reader of the field finds.
 */

import type { CompatSymbol } from './ir.js';
import type { DeclaredTypes, RecordedMember, TypeLookup } from './type-graph.js';
import {
  declaresSupertype,
  listedMembers,
  ownRecord,
  recordedEnumMembers,
  recordedMembers,
  typeParametersOf,
} from './type-graph.js';
import {
  bareTypeName,
  everyNameIn,
  handsBackItsArgument,
  namesWithArguments,
  objectTypeMembers,
  singleArgumentGeneric,
  soleTypeName,
  typeNamesIn,
  unionMembers,
} from './type-names.js';

/** What `acceptsEveryValue` reads beside the two type texts. */
export interface ParameterTypeContext {
  /** `CompatPolicyHints.parameterTypesAreStructural` of the policy the diff
   *  runs under, as it stands: anything but `true` or `false` asks neither
   *  rule. */
  structural: unknown;
  /** The baseline's declared types: what the values callers pass today are
   *  values of. The whole baseline's, where the compared one is a part. */
  baselineTypes: DeclaredTypes;
  /** The candidate's declared types: what the parameter takes now, and what
   *  the code callers have written will be compiled against. */
  candidateTypes: DeclaredTypes;
  /** Which names in the two texts are the SDK's own without being declared
   *  in a snapshot, as the symbols the texts stand in list them. The shape
   *  rule reads it (`localNameAlike`). A caller that states none says the
   *  texts use no such name, which is what a snapshot written before the key
   *  says of every text. */
  localNames?: LocalNamesOfBoth;
}

/**
 * What the two symbols a retyped text stands in list as the SDK's own names
 * (`CompatParameter.localNames`, `CompatSymbol.localNames`): the baseline's
 * symbol for the old text, the candidate's for the new one. Each as it
 * stands in its snapshot, whatever the key holds, and undefined where the
 * symbol has none.
 */
export interface LocalNamesOfBoth {
  baseline: unknown;
  candidate: unknown;
}

/** Two types, the first of which a parameter took and the second of which
 *  it takes now. */
export interface RetypedPair {
  oldType: string;
  newType: string;
}

/**
 * How a new parameter type was found to accept the old one, for the report
 * to say: by the supertype the old type declares, or by shape. `fields` are
 * the object types that were set against each other field by field on the
 * way, none when the unions' members said it all.
 */
export type ParameterTypeAcceptance =
  | ({ rule: 'declared-supertype' } & RetypedPair)
  | { rule: 'shape'; fields: RetypedPair[] };

/**
 * Does `newText` accept every value of `oldText`? Returns the rule that says
 * so, or undefined when neither does or the snapshots cannot tell.
 */
export function acceptsEveryValue(
  oldText: unknown,
  newText: unknown,
  context: ParameterTypeContext,
): ParameterTypeAcceptance | undefined {
  if (typeof oldText !== 'string' || typeof newText !== 'string') return undefined;
  if (context.structural === false) return widensToDeclaredSupertype(oldText, newText, context.candidateTypes);
  if (context.structural !== true) return undefined;
  // The old type is read twice. A value callers pass today is a value of the
  // type as the baseline declares it; the code that names the type will be
  // compiled against the candidate's declaration of it. An argument keeps
  // being taken only when the new type accepts both.
  const fields = new Map<string, RetypedPair>();
  const accepts = (oldTypes: TypeLookup): boolean =>
    acceptsByShape(oldText, newText, {
      oldTypes,
      newTypes: context.candidateTypes,
      oldNames: context.localNames?.baseline,
      newNames: context.localNames?.candidate,
      scopes: new Map(),
      verdicts: new Map(),
      open: new Set(),
      assumed: new Set(),
      settledYes: [],
      fields,
    });
  return accepts(context.baselineTypes) && accepts(oldTypesOfCandidate(context))
    ? { rule: 'shape', fields: [...fields.values()] }
    : undefined;
}

// ---------------------------------------------------------------------------
// A field callers supply
// ---------------------------------------------------------------------------

/**
 * Does the new type of a field still take what callers supply for the field
 * today? Asked of a field of a type a callable takes, with its two type
 * texts, before a rule credits its retype as the swap of one type's name for
 * another's.
 *
 * Such a field is written as well as read. The fork and rename rules answer
 * for the reader: the new type has every field the old one had. This answers
 * for the writer, by one of two rules, and the policy says which, as it does
 * for a parameter:
 *
 *  - **By shape, where parameter types are structural** (`structural: true`;
 *    TypeScript). A caller writes the value in place, as it writes an
 *    argument, so the field is asked what a retyped parameter is
 *    (`acceptsEveryValue`): `owner: Owner` → `OwnerWithCode` keeps taking
 *    `{ name: 'Rex' }` when `OwnerWithCode` has `code?: string`, and not when
 *    it has `code: string`.
 *  - **By what the type requires of its builder, where they are not**
 *    (`structural: false`; every other language). A caller builds the value
 *    by naming its type, and has to name the new one whatever it holds: that
 *    is the migration the downgraded line stands for. What it built the old
 *    type from still has to build the new one (`requiresNoMore`): the type
 *    the new text names has every field of the type the old text names and
 *    requires none it did not require, and so has each model nested in the
 *    two under another name than before.
 *
 * An enum has no field to require. Two enums are asked, under either rule
 * and without one, whether the new one has every value of the old one, by
 * the wire values the enum rename rule compares (`enumValues`): what a
 * caller passes for the old enum is then still a value of the new one, under
 * whichever name.
 *
 * Where the snapshots do not say, the answer is no: a policy that does not
 * state the hint (it is what says how the language accepts a value), a type
 * that is not declared, a class, a type alias recorded by name only, a field
 * whose optionality is not recorded (every field of a snapshot written before
 * the key), and by shape everything `acceptsEveryValue` cannot settle.
 */
export function takesSuppliedValues(oldText: unknown, newText: unknown, context: ParameterTypeContext): boolean {
  if (typeof oldText !== 'string' || typeof newText !== 'string') return false;
  const oldType = bareTypeName(oldText);
  const newType = bareTypeName(newText);
  const keepsValues = enumKeepsEveryValue(oldType, newType, context);
  if (keepsValues !== undefined) return keepsValues;
  if (context.structural === true) return acceptsEveryValue(oldText, newText, context) !== undefined;
  if (context.structural !== false) return false;
  return requiresNoMore(oldType, newType, context, new Set());
}

/**
 * Whether what a caller built `oldType` from still builds `newType`, where a
 * value is accepted by the type it was declared as. The fields are the ones
 * each snapshot lists for the type (`listedMembers`), the old type's in the
 * baseline and the new one's in the candidate, and they say so when the new
 * type
 *
 *  - has every field of the old one, and
 *  - requires none the old one did not require (`fieldsTake`).
 *
 * A field's own type is read for the type it names (`bareTypeName`) and
 * nothing else of its text: these languages spell one type several ways
 * (`Optional[str]`, `str | None`), and no text here is read for what it
 * accepts. So a field is weighed further only where the two sides name two
 * types of the SDK: a model nested in the old type that the new one holds
 * under another name is asked this same question (`home: Home` → `home:
 * HomeWithZip`, whose required `zip` a caller has to come up with as well),
 * and two enums are asked for their values. One name on both sides is one
 * type here, whose own changes are reported on its own lines; two names
 * neither snapshot declares (`str` → `int`) are not weighed.
 *
 * "No" where either type lists no fields the snapshot can vouch for
 * (`listedMembers`). Each pair is asked once: a "no" ends the whole question
 * where it is found, so a pair met again either held or is being asked
 * further up, where it holds unless one of its fields says otherwise.
 */
function requiresNoMore(oldType: string, newType: string, context: ParameterTypeContext, asked: Set<string>): boolean {
  const oldFields = listedMembers(context.baselineTypes, oldType);
  const newFields = listedMembers(context.candidateTypes, newType);
  if (oldFields === undefined || newFields === undefined) return false;
  const pair = JSON.stringify([oldType, newType]);
  if (asked.has(pair)) return true;
  asked.add(pair);
  return fieldsTake(oldFields, newFields, (oldMember, newMember) => {
    const oldField = bareTypeName(oldMember.type);
    const newField = bareTypeName(newMember.type);
    if (oldField === newField) return true;
    const keepsValues = enumKeepsEveryValue(oldField, newField, context);
    if (keepsValues !== undefined) return keepsValues;
    const declared = context.baselineTypes.has(oldField) || context.candidateTypes.has(newField);
    return !declared || requiresNoMore(oldField, newField, context, asked);
  });
}

/**
 * Whether the enum `newType` has every value the enum `oldType` had;
 * undefined when neither name is an enum with a value, "no" when only one
 * is. The members' names are not compared: they are each language's own
 * spelling of the value.
 */
function enumKeepsEveryValue(oldType: string, newType: string, context: ParameterTypeContext): boolean | undefined {
  const oldValues = enumValues(context.baselineTypes, oldType);
  const newValues = enumValues(context.candidateTypes, newType);
  if (oldValues === undefined && newValues === undefined) return undefined;
  if (oldValues === undefined || newValues === undefined) return false;
  return [...oldValues].every((value) => newValues.has(value));
}

/**
 * The wire values of an enum, as the differ's enum rename rule reads them
 * (`collectEnumValueSets`): the value of each `enum_member` symbol the name
 * owns, by its text, less the members that carry none. Undefined for a name
 * that owns no member with a value, which is no enum that rule can pair.
 */
function enumValues(types: TypeLookup, typeName: string): ReadonlySet<string> | undefined {
  const values = new Set<string>();
  for (const member of types.get(typeName)?.enumMembers ?? []) {
    if (member.value !== undefined) values.add(String(member.value));
  }
  return values.size > 0 ? values : undefined;
}

// ---------------------------------------------------------------------------
// Declared: the parameter was widened to a supertype
// ---------------------------------------------------------------------------

/**
 * The old type declares that it extends the new one, and the retype does
 * nothing else: both texts are one declared type's name under an optional
 * spelling or one array suffix (`soleTypeName`), and they are one text with
 * the name swapped. `?RetryOptions` → `?BaseOptions` is; `RetryOptions` →
 * `BaseOptions[]` asks callers for a list, and `?RetryOptions` →
 * `BaseOptions` no longer takes the `null` they may pass.
 *
 * The declaration is the candidate's: the value a caller passes is built
 * from the old type as the SDK declares it now.
 */
function widensToDeclaredSupertype(
  oldText: string,
  newText: string,
  candidateTypes: DeclaredTypes,
): ParameterTypeAcceptance | undefined {
  const oldType = soleTypeName(oldText);
  const newType = soleTypeName(newText);
  if (oldType === undefined || newType === undefined) return undefined;
  if (!sameTextAround(oldText, oldType, newText, newType)) return undefined;
  return declaresSupertype(candidateTypes, oldType, newType)
    ? { rule: 'declared-supertype', oldType, newType }
    : undefined;
}

const IDENTIFIER_CHARACTER = /[A-Za-z0-9_$]/;

/** Whether two texts are one text with a type's name swapped: what stands
 *  around `oldName` in the one is what stands around `newName` in the other. */
function sameTextAround(oldText: string, oldName: string, newText: string, newName: string): boolean {
  const oldPieces = piecesAround(oldText, oldName);
  const newPieces = piecesAround(newText, newName);
  return oldPieces.length === newPieces.length && oldPieces.every((piece, index) => piece === newPieces[index]);
}

/** `text` cut at each whole-word occurrence of `name`: the pieces that stand
 *  before, between and after them. */
function piecesAround(text: string, name: string): string[] {
  const pieces: string[] = [];
  let piece = '';
  let from = 0;
  // An empty name occurs everywhere and names nothing: the text is one piece.
  for (let at = name === '' ? -1 : text.indexOf(name); at !== -1; at = text.indexOf(name, from)) {
    const end = at + name.length;
    const wholeWord =
      !(at > 0 && IDENTIFIER_CHARACTER.test(text[at - 1])) &&
      !(end < text.length && IDENTIFIER_CHARACTER.test(text[end]));
    piece += text.slice(from, at);
    if (wholeWord) {
      pieces.push(piece);
      piece = '';
    } else {
      piece += name;
    }
    from = end;
  }
  pieces.push(piece + text.slice(from));
  pieces[0] = pieces[0].trimStart();
  pieces[pieces.length - 1] = pieces[pieces.length - 1].trimEnd();
  return pieces;
}

// ---------------------------------------------------------------------------
// By shape: the new type keeps every member of the old one
// ---------------------------------------------------------------------------

/** What TypeScript prints in place of the members it leaves out of a long
 *  type: `"a" | "b" | ... 12 more ... | "z"`, `{ id: string; ... 4 more ...; }`. */
const ELIDED = /\.\.\. \d+ more \.\.\./;

interface ShapeContext {
  /** Where an old type's name is looked up: the baseline's declared types,
   *  or `oldTypesOfCandidate`. */
  oldTypes: TypeLookup;
  /** The candidate's declared types, where a new type's name is looked up. */
  newTypes: DeclaredTypes;
  /** `localNames` of the symbol the old text being read stands in, as it
   *  stands there: the parameter's at first, then a field's, a type's or a
   *  type alias's as the reading goes into what the snapshot declares
   *  (`under`). Undefined where the symbol has none. */
  oldNames: unknown;
  /** The same for the new text. */
  newNames: unknown;
  /** A number for each `localNames` read so far (`scopeOf`), to tell one
   *  text read under two of them apart. */
  scopes: Map<unknown, number>;
  /** The verdict of each pair of union members settled so far: a pair is
   *  weighed once, however many unions and fields lead to it. A pair that
   *  uses a local name is kept with the two `localNames` it was read under. */
  verdicts: Map<string, boolean>;
  /** The pairs being weighed. Two types that refer to themselves
   *  (`Tree.children: Tree[]`) come back to their own pair through a field
   *  while it is open; there it is taken to hold, since it does unless one
   *  of its fields says otherwise. */
  open: Set<string>;
  /** The open pairs something was settled on the strength of. */
  assumed: Set<string>;
  /** The pairs settled as accepted, in the order they were: when a pair
   *  that was taken to hold turns out not to, what was settled since it
   *  opened is forgotten and weighed again. */
  settledYes: string[];
  /** The pairs of different object types found to accept each other by
   *  their fields, for the report to name. */
  fields: Map<string, RetypedPair>;
}

/**
 * The old types as the code callers have written will meet them: each name by
 * the candidate's declaration where it has one, by the baseline's where the
 * candidate dropped the type (its removal is reported on its own line, and a
 * value written without the name is still one of the baseline's type).
 */
function oldTypesOfCandidate(context: ParameterTypeContext): TypeLookup {
  return { get: (name) => context.candidateTypes.get(name) ?? context.baselineTypes.get(name) };
}

/**
 * Every member of the old union is accepted by a member of the new one. A
 * text that is no union is a union of one (`unionMembers`), so this is also
 * the question for two plain types. `string` → `string | number` and
 * `Options` → `Options | undefined` keep every member; `string | number` →
 * `string` and `string | null` → `string | undefined` lose one.
 *
 * A type alias the snapshot records by its text stands for that text on
 * either side (`type PetId = string | number` is `string` and `number`), so
 * a union reads the same written in place or under a name.
 */
function acceptsByShape(oldText: string, newText: string, context: ShapeContext): boolean {
  return membersAccept(
    membersBehindAliases(unionMembers(oldText), context.oldNames, context.oldTypes),
    membersBehindAliases(unionMembers(newText), context.newNames, context.newTypes),
    context,
  );
}

/** A member of a union, with the `localNames` of the symbol its text stands
 *  in: the union's own, or those of the type alias the member came out of. */
interface UnionMember {
  text: string;
  names: unknown;
}

function membersAccept(
  oldMembers: readonly UnionMember[] | undefined,
  newMembers: readonly UnionMember[] | undefined,
  context: ShapeContext,
): boolean {
  if (oldMembers === undefined || newMembers === undefined) return false;
  return oldMembers.every((oldMember) =>
    newMembers.some((newMember) =>
      memberAccepts(oldMember.text, newMember.text, under(context, oldMember.names, newMember.names)),
    ),
  );
}

/**
 * `members` with each type alias recorded by its text replaced by the
 * members of that text, through as many aliases as it takes. Each alias is
 * read once, so one that stands for itself (`type A = A | string`) adds what
 * else it stands for and ends. Undefined when `members` is, or an alias's
 * text does not read as a union.
 *
 * `names` is the `localNames` the members stand under. A member it lists is
 * the SDK's own name and is left as it stands: with a type parameter
 * `PetId` in scope, `PetId` is not the type alias a snapshot declares under
 * that name. What an alias holds stands under the alias's own.
 */
function membersBehindAliases(
  members: readonly string[] | undefined,
  names: unknown,
  types: TypeLookup,
): UnionMember[] | undefined {
  if (members === undefined) return undefined;
  const behind: UnionMember[] = [];
  const kept = new Set<string>();
  const read = new Set<string>();
  const pending = members.map((text) => ({ text, names }));
  for (let next = 0; next < pending.length; next++) {
    const member = pending[next];
    const isLocal = localText(member.names, member.text) !== undefined;
    if (!isLocal && read.has(member.text)) continue;
    const alias = isLocal ? undefined : aliasText(types, member.text);
    if (alias === undefined) {
      // One text under one `localNames` is one member.
      const isKept =
        kept.has(member.text) && behind.some((other) => other.text === member.text && other.names === member.names);
      if (!isKept) behind.push(member);
      kept.add(member.text);
      continue;
    }
    read.add(member.text);
    const held = unionMembers(alias.text);
    if (held === undefined) return undefined;
    for (const text of held) pending.push({ text, names: alias.names });
  }
  // An alias that stands for nothing but itself leaves no member to ask
  // about, which is no answer.
  return behind.length > 0 ? behind : undefined;
}

/**
 * One member of the new union accepts one member of the old. Each is read for
 * what it is, the old one in the old snapshot and the new one in the new:
 *
 *  - an array, or a generic that hands its argument back, of a type that
 *    accepts the old one's (`holderAccepts`);
 *  - an object type that keeps the old one's fields (`fieldsAccept`), each
 *    of the two a declared type or written in place;
 *  - an enum that keeps the old one's members (`enumAccepts`).
 *
 * That holds for two members of one text as well: the same name may stand
 * for two declarations (`Options` that lost a field, `Id[]` over an alias
 * that lost a member), and nothing else may report it, since a type alias's
 * text is compared nowhere and `oagen verify` leaves a type the spec does
 * not derive out of its comparison.
 *
 * Anything else is accepted as the same text only, and only when that text
 * stands for one type on both sides (`readsAlike`): a primitive, a literal,
 * any other generic (`Record<string, Old>`), a tuple, a function type. So a
 * literal is not accepted by the primitive that would take it (`'asc'` →
 * `string`).
 *
 * A text the extractor cut short (`ELIDED`) is not the type: two of them
 * that read alike may differ in what was left out, so neither is accepted,
 * the same text included.
 *
 * Whichever way the two are read, a name either uses that is the SDK's own
 * without being declared in a snapshot has to stand for one thing on both
 * sides first (`localNamesAlike`). The readers above know a name by what a
 * snapshot declares under it, and a type parameter `Options` is not the
 * interface of that name.
 */
function memberAccepts(oldMember: string, newMember: string, context: ShapeContext): boolean {
  if (ELIDED.test(oldMember) || ELIDED.test(newMember)) return false;
  const usesLocalName = namesLocalName(oldMember, context) || namesLocalName(newMember, context);
  const pair = JSON.stringify(
    usesLocalName
      ? [oldMember, newMember, scopeOf(context.oldNames, context), scopeOf(context.newNames, context)]
      : [oldMember, newMember],
  );
  const settled = context.verdicts.get(pair);
  if (settled !== undefined) return settled;
  if (context.open.has(pair)) {
    context.assumed.add(pair);
    return true;
  }

  context.open.add(pair);
  const settledBefore = context.settledYes.length;
  const verdict =
    (!usesLocalName || localNamesAlike([oldMember, newMember], context)) &&
    (holderAccepts(oldMember, newMember, context) ??
      fieldsAccept(oldMember, newMember, context) ??
      enumAccepts(oldMember, newMember, context) ??
      (oldMember === newMember && readsAlike(oldMember, context, new Set())));
  context.open.delete(pair);
  // What was settled on the strength of this pair holding does not stand
  // when it does not. A "no" needs no such care: taking a pair to hold can
  // only turn a "no" into a "yes".
  if (!verdict && context.assumed.has(pair)) {
    for (const forgotten of context.settledYes.splice(settledBefore)) {
      context.verdicts.delete(forgotten);
      // `fields` knows a pair by its two texts alone.
      context.fields.delete(JSON.stringify((JSON.parse(forgotten) as unknown[]).slice(0, 2)));
    }
  }
  context.assumed.delete(pair);
  context.verdicts.set(pair, verdict);
  if (verdict) context.settledYes.push(pair);
  return verdict;
}

/**
 * Whether a text that is the same on both sides stands for one type on both:
 * every type it depends on (`everyNameIn`: an argument of `Partial<…>` and
 * the type a template literal is built with included) is one type in the
 * two snapshots. A name the SDK declares without a snapshot recording it has
 * to be listed alike by the two symbols the text stands in
 * (`localNameAlike`), and a name a snapshot declares has to be declared alike
 * in the two (`declaredAlike`); a name that is both is asked both. A text cut
 * short (`ELIDED`) is not known to. Each name is read once, so a type that
 * mentions itself ends.
 */
function readsAlike(text: string, context: ShapeContext, read: Set<string>): boolean {
  if (ELIDED.test(text)) return false;
  const local = localNamesIn(text, context);
  if (local === undefined || !local.every((name) => localNameAlike(name, context, read))) return false;
  // The names the text hands type arguments to: `Page` in `Page<Pet>`.
  const withArguments = new Set(namesWithArguments(text, '<').flatMap(everyNameIn));
  for (const name of everyNameIn(text)) {
    const reading = withArguments.has(name) ? `${name}<>` : name;
    if (read.has(reading)) continue;
    read.add(reading);
    if (!declaredAlike(name, withArguments.has(name), context, read)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Local names: the SDK's own, which no snapshot declares
// ---------------------------------------------------------------------------

/**
 * What a symbol's `localNames` holds for `name`: its text; `null` when it
 * lists the name with none; undefined when it does not list the name.
 *
 * The key is read as it stands in the snapshot. A list is an object of
 * names, and a name it holds anything but a text for (an empty one says
 * nothing either) is listed with none. Anything else under the key (an
 * array, a text, `null`) says the symbol has such names and not which, so
 * every name is then listed with none.
 */
function localText(names: unknown, name: string): string | null | undefined {
  if (names === undefined) return undefined;
  if (typeof names !== 'object' || names === null || Array.isArray(names)) return null;
  if (!Object.hasOwn(names, name)) return undefined;
  const text = (names as Record<string, unknown>)[name];
  return typeof text === 'string' && text !== '' ? text : null;
}

/**
 * The names a text uses that either of the two symbols it is read under
 * lists as local; undefined when one of them holds something else than a
 * list under the key, which says the text uses such names and not which.
 *
 * Each listed name is looked for in the text, as a whole word: the lists say
 * which words are names, in whatever script the SDK writes its identifiers.
 */
function localNamesIn(text: string, context: ShapeContext): string[] | undefined {
  const used = new Set<string>();
  for (const names of [context.oldNames, context.newNames]) {
    if (names === undefined) continue;
    if (typeof names !== 'object' || names === null || Array.isArray(names)) return undefined;
    for (const name of Object.keys(names)) {
      if (writesName(text, name)) used.add(name);
    }
  }
  return [...used];
}

/** A character an identifier may go on with, in any script. */
const IDENTIFIER_PART = /[\p{ID_Continue}$\u200c\u200d]/u;

/** Whether a text writes `name` as a word of its own: not as a part of a
 *  longer identifier (`Filter` in `PetFilter`, `T` in `Tag`). */
function writesName(text: string, name: string): boolean {
  if (name === '') return false;
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    const end = at + name.length;
    const startsAWord = at === 0 || !IDENTIFIER_PART.test(text[at - 1]);
    const endsAWord = end === text.length || !IDENTIFIER_PART.test(text[end]);
    if (startsAWord && endsAWord) return true;
  }
  return false;
}

/** Whether a text uses a name either of the two symbols it is read under
 *  lists as local, or may, for all they say. */
function namesLocalName(text: string, context: ShapeContext): boolean {
  if (context.oldNames === undefined && context.newNames === undefined) return false;
  return localNamesIn(text, context)?.length !== 0;
}

function isLocalName(name: string, context: ShapeContext): boolean {
  return localText(context.oldNames, name) !== undefined || localText(context.newNames, name) !== undefined;
}

/** Whether every local name the texts use stands for one thing on both
 *  sides (`localNameAlike`). */
function localNamesAlike(texts: readonly string[], context: ShapeContext): boolean {
  const read = new Set<string>();
  return texts.every((text) => {
    const local = localNamesIn(text, context);
    return local !== undefined && local.every((name) => localNameAlike(name, context, read));
  });
}

/**
 * Whether `name`, where either of the two symbols a text stands in lists it
 * as local, stands for one thing in the two snapshots.
 *
 * A name neither lists is not asked here: it is a type a snapshot declares
 * (`declaredAlike`), a global or another package's. A listed name is a type
 * parameter in scope or a declaration the SDK does not export, and all a
 * snapshot holds of it is the text the extractor wrote beside it. So it is
 * one thing only when both symbols list it with a text, the two texts are
 * the same, and that text reads alike in turn: `T extends Filter` changes
 * with `Filter`. Listed on one side alone (a snapshot written before the
 * key, a name that was a global and is a type parameter now), or with no
 * text (a class, a namespace, a function), it is not.
 *
 * The text is read under the same two symbols, which list every local name
 * it uses in turn.
 */
function localNameAlike(name: string, context: ShapeContext, read: Set<string>): boolean {
  const oldText = localText(context.oldNames, name);
  const newText = localText(context.newNames, name);
  if (oldText === undefined && newText === undefined) return true;
  if (typeof oldText !== 'string' || oldText !== newText) return false;
  // No type's name holds a space, so this is none `declaredAlike` reads.
  const reading = `local ${scopeOf(context.oldNames, context)} ${scopeOf(context.newNames, context)} ${name}`;
  if (read.has(reading)) return true;
  read.add(reading);
  return readsAlike(oldText, context, read);
}

/** A number for a `localNames` as it stands in its snapshot, the same for
 *  the same one. */
function scopeOf(names: unknown, context: ShapeContext): number {
  let scope = context.scopes.get(names);
  if (scope === undefined) {
    scope = context.scopes.size;
    context.scopes.set(names, scope);
  }
  return scope;
}

/** `context`, for two texts that stand in other symbols than the ones read
 *  so far. What was settled is kept: a pair is told apart by the names it
 *  was read under where it uses one of them. */
function under(context: ShapeContext, oldNames: unknown, newNames: unknown): ShapeContext {
  return context.oldNames === oldNames && context.newNames === newNames ? context : { ...context, oldNames, newNames };
}

/**
 * Whether the two snapshots declare one type under `name`.
 *
 * A name neither declares is one type as far as the snapshots' declarations
 * go: a primitive, a global, a type of another package. Whether it is the
 * SDK's own all the same (a type parameter, a type it does not export) is
 * `localNameAlike`'s to say, which `readsAlike` asks beside this. A name one
 * declares and the other does not is not. A name both declare is one type
 * when what the snapshots record of it is the same and says all of it:
 *
 *  - Its type parameters, by name and in order. A type the text hands type
 *    arguments to (`withArguments`) has to record some: without them nothing
 *    says which parameter takes which argument.
 *  - An enum: its members, each with its value.
 *  - A type alias recorded by its text: the text, which reads alike in turn.
 *    So is an object alias that takes type parameters, since what
 *    `{ [K in keyof T]?: string }` comes to is in none of its fields.
 *  - Any other object type: its fields, each with the same optionality and
 *    the same type text, which reads alike in turn. They are read through
 *    `extends` where both snapshots record the type whole
 *    (`recordedMembers`), so a field may move to a supertype. Where one does
 *    not, the type's own record is compared (`ownRecord`): its fields, the
 *    entries of its `extends` and the texts of the members no field lists,
 *    each reading alike in turn.
 *
 * Nothing else is taken for one type because it has one name: a class (its
 * properties carry no optionality and its private members are not in the
 * snapshot), a type recorded by name only, a type with members no field
 * lists and no text for them, a type of a snapshot written before these keys.
 * What such a type accepts may have changed with no line of the report to
 * say so: `interface Options { [key: string]: string }` to an index signature
 * of `number` is two types, and no field of either differs.
 *
 * Each text of a declaration is read under the `localNames` of the symbol
 * that carries it: a field's under the field's, the rest under the type's.
 */
function declaredAlike(name: string, withArguments: boolean, context: ShapeContext, read: Set<string>): boolean {
  const oldType = context.oldTypes.get(name);
  const newType = context.newTypes.get(name);
  if (oldType === undefined && newType === undefined) return true;
  const oldSymbol = oldType?.symbol;
  const newSymbol = newType?.symbol;
  if (oldSymbol === undefined || newSymbol === undefined) return false;

  const parameters = typeParametersOf(oldSymbol);
  if (parameters === undefined || !sameTexts(parameters, typeParametersOf(newSymbol))) return false;
  if (withArguments && parameters.length === 0) return false;

  if (oldSymbol.kind === 'enum' || newSymbol.kind === 'enum') {
    const oldValues = recordedEnumMembers(context.oldTypes, name);
    const newValues = recordedEnumMembers(context.newTypes, name);
    if (oldValues === undefined || newValues === undefined || oldValues.size !== newValues.size) return false;
    return [...oldValues].every(([member, value]) => newValues.get(member) === value);
  }

  const ofTheType = under(context, oldSymbol.localNames, newSymbol.localNames);
  const oldText = comparedText(oldSymbol, parameters.length > 0);
  const newText = comparedText(newSymbol, parameters.length > 0);
  if (oldText !== undefined || newText !== undefined) {
    if (oldText === undefined || newText === undefined || oldText.trim() !== newText.trim()) return false;
    return readsAlike(oldText, ofTheType, read);
  }

  const oldFields = recordedMembers(context.oldTypes, name);
  const newFields = recordedMembers(context.newTypes, name);
  if (oldFields !== undefined && newFields !== undefined) return fieldsReadAlike(oldFields, newFields, context, read);

  const oldRecord = ownRecord(context.oldTypes, name);
  const newRecord = ownRecord(context.newTypes, name);
  if (oldRecord === undefined || newRecord === undefined) return false;
  if (!sameTexts(oldRecord.supertypes, newRecord.supertypes)) return false;
  if (!sameTexts(oldRecord.unlistedMembers, newRecord.unlistedMembers)) return false;
  if (!fieldsReadAlike(oldRecord.members, newRecord.members, context, read)) return false;
  return [...oldRecord.supertypes, ...oldRecord.unlistedMembers].every((text) => readsAlike(text, ofTheType, read));
}

/** The text a declared type is compared by: what a type alias recorded by
 *  its text stands for (`aliasText`), and what an object alias stands for
 *  when it takes type parameters. */
function comparedText(symbol: CompatSymbol, takesTypeParameters: boolean): string | undefined {
  if (symbol.kind !== 'alias' || typeof symbol.aliasOf !== 'string') return undefined;
  return symbol.extends === undefined || takesTypeParameters ? symbol.aliasOf : undefined;
}

/** Whether two types have the same fields: each with the same optionality
 *  and the same type text, which stands for one type on both sides. */
function fieldsReadAlike(
  oldFields: ReadonlyMap<string, RecordedMember>,
  newFields: ReadonlyMap<string, RecordedMember>,
  context: ShapeContext,
  read: Set<string>,
): boolean {
  if (oldFields.size !== newFields.size) return false;
  for (const [fieldName, oldField] of oldFields) {
    const newField = newFields.get(fieldName);
    if (newField === undefined || newField.optional !== oldField.optional) return false;
    if (newField.type.trim() !== oldField.type.trim()) return false;
    // Two texts cut short may read alike and differ in what was left out,
    // which `readsAlike` refuses.
    if (!readsAlike(oldField.type, under(context, oldField.localNames, newField.localNames), read)) return false;
  }
  return true;
}

function sameTexts(texts: readonly string[], others: readonly string[] | undefined): boolean {
  return others !== undefined && texts.length === others.length && texts.every((text, index) => text === others[index]);
}

/**
 * Two enums, weighed by their members; undefined when neither name is an
 * enum whose members a snapshot records.
 *
 * The new enum takes every value of the old one when it is the same enum, by
 * its name, and has each of the old one's members with the value it had: an
 * enum may gain a member. Two enums of different names are two types
 * whatever their members, and a member that is gone or stands for another
 * value is one callers may be passing.
 */
function enumAccepts(oldMember: string, newMember: string, context: ShapeContext): boolean | undefined {
  const oldValues = recordedEnumMembers(context.oldTypes, oldMember);
  const newValues = recordedEnumMembers(context.newTypes, newMember);
  if (oldValues === undefined && newValues === undefined) return undefined;
  if (oldMember !== newMember || oldValues === undefined || newValues === undefined) return false;
  return [...oldValues].every(([member, value]) => newValues.get(member) === value);
}

/**
 * Two types that hold values of another, weighed by what they hold; undefined
 * when the two are not such a pair.
 *
 *  - Two arrays: `Old[]` → `New[]`. A `readonly` array takes a writable one
 *    (`Old[]` → `readonly New[]`), and a writable array does not take a
 *    `readonly` one.
 *  - Two generics of one name around one argument, when the generic is known
 *    to hand its argument back and never take it (`handsBackItsArgument`: a
 *    promise, a collection), neither snapshot declares a type of that name
 *    and neither symbol lists it as local: `Promise<Old>` → `Promise<New>`. This is the list a field or a
 *    return narrowed to a declared subtype is read through, and it serves
 *    the other way around for the same reason: a `Promise<Old>` is a
 *    `Promise<New>` exactly when an `Old` is a `New`. Whether a `Sink<Old>`
 *    is a `Sink<New>` depends on how `Sink` uses its argument, which neither
 *    a type text nor the snapshot says.
 */
function holderAccepts(oldMember: string, newMember: string, context: ShapeContext): boolean | undefined {
  const oldArray = arrayOf(oldMember);
  const newArray = arrayOf(newMember);
  if (oldArray !== undefined && newArray !== undefined) {
    if (oldArray.readonly && !newArray.readonly) return false;
    return acceptsByShape(oldArray.element, newArray.element, context);
  }
  const oldGeneric = singleArgumentGeneric(oldMember);
  const newGeneric = singleArgumentGeneric(newMember);
  if (oldGeneric === undefined || newGeneric === undefined || oldGeneric.generic !== newGeneric.generic) {
    return undefined;
  }
  const ofTheSdk = typeNamesIn(oldGeneric.generic).some(
    (name) =>
      context.oldTypes.get(name) !== undefined ||
      context.newTypes.get(name) !== undefined ||
      isLocalName(name, context),
  );
  if (ofTheSdk || !handsBackItsArgument(oldGeneric.generic)) return undefined;
  return acceptsByShape(oldGeneric.argument, newGeneric.argument, context);
}

/** An array type's element, and whether the array is `readonly`:
 *  `Foo[]`, `(Foo | null)[]`, `readonly Foo[]`. */
function arrayOf(member: string): { element: string; readonly: boolean } | undefined {
  if (!member.endsWith('[]')) return undefined;
  const element = member.slice(0, -2);
  return element.startsWith('readonly ')
    ? { element: element.slice('readonly '.length), readonly: true }
    : { element, readonly: false };
}

/** The text a type alias stands for, when the snapshot records the alias by
 *  that text and not by its members (`type PetId = string | number`,
 *  `type Old = New`), with the `localNames` the alias's symbol reads it
 *  under. An alias of an object shape is read by its fields. */
function aliasText(types: TypeLookup, name: string): UnionMember | undefined {
  const symbol = types.get(name)?.symbol;
  return symbol?.kind === 'alias' && symbol.extends === undefined && typeof symbol.aliasOf === 'string'
    ? { text: symbol.aliasOf, names: symbol.localNames }
    : undefined;
}

/**
 * The object type `newType` takes every value of `oldType`, held in a
 * variable of the old type or written as an object literal at the call site:
 *
 *  - it has every field of the old type, so no literal names a field it does
 *    not know;
 *  - each with a type that accepts the old field's (the same question, asked
 *    of the two field types);
 *  - it requires no field the old type did not require, so no value comes
 *    up short.
 *
 * So the new type may add optional fields, make required ones optional and
 * widen a field's type. Undefined when neither is an object type whose
 * fields are known whole (see `fieldsOf`), which leaves the two to be read
 * as texts; "no" when only one is. A type without fields takes any object,
 * so it is accepted by another without fields and by nothing else: it does
 * not say what callers pass.
 *
 * A declaration between the two is not read. `interface Old extends New`
 * says every `Old` is a `New`, and still a literal that names a field of
 * `Old` alone is refused where a `New` is expected, so the fields decide
 * with or without it.
 */
function fieldsAccept(oldType: string, newType: string, context: ShapeContext): boolean | undefined {
  const oldFields = fieldsOf(oldType, context.oldTypes, context.oldNames);
  const newFields = fieldsOf(newType, context.newTypes, context.newNames);
  if (oldFields === undefined && newFields === undefined) return undefined;
  if (oldFields === undefined || newFields === undefined) return false;
  if (oldFields.size === 0) return newFields.size === 0;
  const accepts = (oldField: RecordedMember, newField: RecordedMember): boolean =>
    acceptsByShape(oldField.type, newField.type, under(context, oldField.localNames, newField.localNames));
  if (!fieldsTake(oldFields, newFields, accepts)) return false;
  if (oldType !== newType) context.fields.set(JSON.stringify([oldType, newType]), { oldType, newType });
  return true;
}

/**
 * Whether a type with `newFields` takes what a value with `oldFields` is
 * built from:
 *
 *  - it requires no field the old type did not require. A field the old type
 *    lacked, or let its builder leave out, is one such a value may come
 *    without;
 *  - it has every field of the old type, each with a type that `accepts` the
 *    old field's.
 */
function fieldsTake(
  oldFields: ReadonlyMap<string, RecordedMember>,
  newFields: ReadonlyMap<string, RecordedMember>,
  accepts: (oldField: RecordedMember, newField: RecordedMember) => boolean,
): boolean {
  for (const [name, newField] of newFields) {
    if (!newField.optional && oldFields.get(name)?.optional !== false) return false;
  }
  for (const [name, oldField] of oldFields) {
    const newField = newFields.get(name);
    if (newField === undefined || !accepts(oldField, newField)) return false;
  }
  return true;
}

/**
 * The fields of an object type, each required or not: an object type written
 * in place, read from its text (`objectTypeMembers`), or a declared type
 * whose fields the snapshot records whole (`recordedMembers`). Undefined for
 * anything else, and for either kind when the fields are not all a value may
 * carry.
 *
 * A field's type is weighed as it stands, an `undefined` included. A
 * declared type's field is read as the checker resolves it
 * (`RecordedMember.type`): without the `undefined` optionality adds, and with
 * one the SDK wrote under `exactOptionalPropertyTypes`, where an optional
 * `name?: string | undefined` takes a value an optional `name?: string` does
 * not. An object type written in place is printed with `| undefined` on each
 * optional member where the SDK is not compiled with that option, and
 * nothing in its text says which of the two it is. So an optional member
 * written in place with one is not accepted by a declared field without one,
 * though the reverse is.
 *
 * Each field carries the `localNames` its type text is read under: a
 * declared field its own symbol's, a field written in place the ones the
 * text around it stands under (`names`), since it is a part of that text.
 */
function fieldsOf(member: string, types: TypeLookup, names: unknown): ReadonlyMap<string, RecordedMember> | undefined {
  const inPlace = objectTypeMembers(member);
  if (inPlace === undefined) return recordedMembers(types, member);
  if (names === undefined) return inPlace;
  return new Map([...inPlace].map(([name, field]) => [name, { ...field, localNames: names }]));
}
