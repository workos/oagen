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
 *
 * What a reader finds is the last question here, `keepsWhatWasRead`: a value
 * callers read may move to a new type that has every field of the old one,
 * and then each field it keeps has to hand back a type the old field's type
 * takes. It is the shape rule asked the other way around, one field at a
 * time, since a new type may add what it likes for a reader.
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
  /** Tells if the differ reads two type texts of one member as one type. It
   *  is the comparison that the classifier makes for a field that changed in
   *  place, and it knows the spellings that a language has for one type. The
   *  question of the reader gets the same comparison
   *  (`ReadTypeContext.sameType`). `keptFieldTakes` asks it for the two texts
   *  of a kept field. When a caller gives none, the question compares the two
   *  texts as written. */
  sameType?: (oldText: string, newText: string) => boolean;
  /** Returns the members of the union that a type text is, as the classifier
   *  reads the text (`canonicalUnionMembers`). `holdsEveryMember` uses it to
   *  learn if the new type of a kept field holds each member of the old type.
   *  When a caller gives none, no union is read: a text is its one member. */
  unionMembers?: (typeText: string) => string[];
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
 * Such a field is written as well as read. The fork, rename and
 * declared-subtype rules answer for the reader: the new type has every field
 * the old one had, or declares that it is a kind of it. This answers for the
 * writer, by one of two rules, and the policy says which, as it does for a
 * parameter:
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
 *    the new text names has every field of the type the old text names,
 *    requires none it did not require, and keeps each field under a type
 *    that takes the values of the old field (`keptFieldTakes`). That type is
 *    the same type, a union with more members, or a model that the two hold
 *    under a different name and that gets the same question in turn.
 *    `name: str` kept as `name: int` gets a "no", as it does for a reader.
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
 *  - has every field of the old one,
 *  - requires none the old one did not require (`fieldsTake`), and
 *  - keeps each field under a type that takes the values that callers
 *    supply for the old field (`keptFieldTakes`).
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
  return fieldsTake(oldFields, newFields, (oldMember, newMember) =>
    keptFieldTakes(oldMember.type, newMember.type, context, asked),
  );
}

/**
 * Tells if a field that the new type keeps still takes the values that
 * callers supply for it: each value of the type of the old field must be a
 * value of the type of the new field. A reader gets the opposite question
 * for the same field (`memberHandsBack`), from the same two type texts and
 * with the same comparison (`ParameterTypeContext.sameType`).
 *
 * The answer is "yes" in two cases.
 *
 *  - The new text holds each member of the old text (`holdsEveryMember`).
 *    The two are one type to the differ, or the new type is a union with
 *    more members. `Optional[str]` kept as `str | None` is one type.
 *    `name: str` kept as `name: str | int`, and `nick: str` kept as
 *    `nick: str | None`, take each value that callers pass.
 *  - The new text holds each member of the old text after the name of one
 *    declared type is swapped (`swappedTypes`), and the new type of that
 *    pair takes the values of the old type. Two enums get the question
 *    about their values (`enumKeepsEveryValue`). All other pairs get
 *    `requiresNoMore`. Thus a model that the two types hold under different
 *    names gets the same question as the two types: `home: Home` →
 *    `home: HomeWithZip` needs the required `zip` from a caller too. The
 *    name can stand in any text (`dict[str, Home]` →
 *    `dict[str, HomeWithZip]`) and near more members (`Home` →
 *    `HomeWithZip | None`).
 *
 * When more than one name can be the swapped name (`Home` →
 * `HomeB | HomeC`), each of the types must take the values of the old type.
 * Then the answer does not change with the order of the members of a union.
 * A "no" also stops the full question, and thus `requiresNoMore` can ask
 * each pair one time.
 *
 * All other kept fields get a "no": fewer members or different members
 * (`str | int` kept as `str`, `str` kept as `int`), a list in the place of
 * one value, a wider type in an argument, and two swapped names.
 * `list[str]` kept as `list[str | int]` is such an argument: code writes to
 * a list and reads it, so a list is not a list of the wider type. The
 * function reads a text for its members only. `str` does not go into `Any`
 * or `object`, and `int` does not go into `float`. The differ calls each of
 * these a different type in place too.
 *
 * The form that tells if a key is optional is not a part of the type of the
 * key (`withoutKeyRequirement`). The snapshot records it as the `optional`
 * of the field, and `fieldsTake` reads that.
 */
function keptFieldTakes(oldText: string, newText: string, context: ParameterTypeContext, asked: Set<string>): boolean {
  const declares = (name: string): boolean => context.baselineTypes.has(name) || context.candidateTypes.has(name);
  const oldType = withoutKeyRequirement(oldText, declares);
  const newType = withoutKeyRequirement(newText, declares);
  const holds = (oldSide: string, newSide: string): boolean => holdsEveryMember(oldSide, newSide, context);
  if (holds(oldType, newType)) return true;
  const swapped = [
    ...swappedTypes(
      oldType,
      newType,
      (name) => context.baselineTypes.has(name),
      (name) => context.candidateTypes.has(name),
      holds,
      context.sameType ?? sameText,
    ),
  ];
  return (
    swapped.length > 0 &&
    swapped.every((pair) => enumKeepsEveryValue(...pair, context) ?? requiresNoMore(...pair, context, asked))
  );
}

/** The comparison for a caller that gives none: two texts are one type only
 *  when they are the same text. */
const sameText = (oldText: string, newText: string): boolean => oldText === newText;

/**
 * Tells if the type of `newText` holds each member of the type of
 * `oldText`. This is true when the two are one type to the differ
 * (`ParameterTypeContext.sameType`). It is also true when each member of
 * the union of the old text is a member of the union of the new text
 * (`ParameterTypeContext.unionMembers`). A text that is no union is its one
 * member. Thus `str | int` and `Optional[str]` hold `str`, and `str` does
 * not hold `str | int`.
 *
 * The function compares the members as the reader gives them: each is a
 * text in the one form that the reader has for a type. It does not give
 * them to `sameType` again. A member that is read without the text around
 * it can be a different type than the part that it was. When a caller gives
 * no reader of a union, a text holds a second text only when the two are one
 * type.
 */
function holdsEveryMember(oldText: string, newText: string, context: ParameterTypeContext): boolean {
  if (oldText === newText || (context.sameType?.(oldText, newText) ?? false)) return true;
  if (context.unionMembers === undefined) return false;
  const oldMembers = context.unionMembers(oldText);
  const newMembers = new Set(context.unionMembers(newText));
  // No type holds a text that gives no member.
  return oldMembers.length > 0 && oldMembers.every((member) => newMembers.has(member));
}

/** The forms that PEP 655 puts around the type of a `TypedDict` key. They
 *  tell if the key is optional. */
const KEY_REQUIREMENT_FORMS = new Set(['Required', 'NotRequired']);

/** The module paths under which a name is the `typing` form of that name: no
 *  path (the text imports the name), and the two modules that define it. */
const TYPING_MODULES = new Set(['', 'typing', 'typing_extensions']);

/**
 * Returns the type text of a key without the form that tells if the key is
 * optional: `NotRequired[str]` and `Required[str]` give `str`.
 *
 * The Python extractor keeps the form in the type text of a `TypedDict`
 * key, and records its meaning as the `optional` of the field. Thus, for
 * the code that builds the type, the form is not a part of the type of the
 * key. `name: str` kept as `name: NotRequired[str]` asks less of a builder
 * and takes the same values, and `fieldsTake` reads the first part.
 *
 * The function reads the form only where it is around the full text, with
 * no module path or with `typing.` or `typing_extensions.`. It does not
 * read the form when a snapshot declares a type of that name: a
 * `Required[T]` of the SDK is a type as all others. In all other positions
 * the text stays as written, with the form: in `ReadOnly[...]` or
 * `Annotated[..., …]`, in a quoted annotation, with a module alias. Two
 * such texts are one type only when they are the same text.
 */
function withoutKeyRequirement(typeText: string, declares: (name: string) => boolean): string {
  let text = typeText.trim();
  for (;;) {
    const form = text.endsWith(']') ? singleArgumentGeneric(text) : undefined;
    if (form === undefined) return text;
    const dot = form.generic.lastIndexOf('.');
    const name = form.generic.slice(dot + 1);
    if (!KEY_REQUIREMENT_FORMS.has(name) || !TYPING_MODULES.has(form.generic.slice(0, Math.max(dot, 0)))) return text;
    if (declares(name)) return text;
    // The argument is shorter than the text it stood in, so this ends.
    text = form.argument.trim();
  }
}

/**
 * Gives the pairs of declared types whose names make the difference between
 * two type texts. A pair fits when the two texts are `alike` after `oldType`
 * replaces `newType` in `newText`. A reader asks for one type (`sameType`).
 * A writer asks for a type that holds each member of the old type
 * (`holdsEveryMember`).
 *
 * `home: Home` → `home: HomeB` gives `Home` and `HomeB`. So do `list[Home]`
 * → `list[HomeB]`, `[]Home` → `[]HomeB` and `Optional[Home]` →
 * `HomeB | None`. `Home` → `list[HomeB]` gives no pair, and neither do two
 * swapped names.
 *
 * The function tries each name that the two texts contain (`everyNameIn`).
 * Thus it reads through the spelling that each language has for a list or a
 * map: only the text around the name must be alike on the two sides.
 * `isOldType` and `isNewType` tell which names are types that the question
 * can ask about, in the baseline and in the candidate.
 *
 * A name is swapped only where the name of a type can stand
 * (`typePositions`). `Literal["Home"]` → `Literal["HomeB"]` is a change of a
 * value: it gives no pair, with or without declared types `Home` and
 * `HomeB`. `sameType` tells if the language reads a quoted name as the name.
 *
 * Each pair that fits comes one time, in the order in which the new text
 * has its names. Two texts that must be one type have one such pair. A text
 * that must only hold the members of the other text can have more (`Home` →
 * `HomeB | HomeC`).
 */
function* swappedTypes(
  oldText: string,
  newText: string,
  isOldType: (name: string) => boolean,
  isNewType: (name: string) => boolean,
  alike: (oldText: string, newText: string) => boolean,
  sameType: (oldText: string, newText: string) => boolean,
): Generator<[oldType: string, newType: string]> {
  const oldTypes = everyNameIn(oldText).filter(isOldType);
  const named = typePositions(newText, sameType, (name) => isOldType(name) || isNewType(name));
  for (const newType of everyNameIn(newText).filter(isNewType)) {
    const around = piecesAround(newText, newType, (at) => named[at]);
    // The name stands only in values: there is no name to swap.
    if (around.length === 1) continue;
    for (const oldType of oldTypes) {
      if (oldType !== newType && alike(oldText.trim(), around.join(oldType))) yield [oldType, newType];
    }
  }
}

/** The characters that open a bracket pair, each with the character that
 *  closes it. */
const BRACKETS = new Map([
  ['[', ']'],
  ['(', ')'],
  ['<', '>'],
  ['{', '}'],
]);

/** The form whose arguments are values (PEP 586), and the form whose
 *  arguments after the first are values (PEP 593). */
const LITERAL_FORM = 'Literal';
const ANNOTATED_FORM = 'Annotated';

/** The characters of type syntax. A run between two quote characters that
 *  has one of them is not a string literal: the two quote characters are
 *  apostrophes of a different meaning (Rust lifetimes, `&'a Foo, &'b Bar`).
 *  `type-names.ts` reads a string literal with the same rule. */
const TYPE_SYNTAX = /[<>()[\]{}&,]/;

/**
 * Tells, for each index of a type text, if the name of a type can stand
 * there. `swappedTypes` swaps a name only at such an index.
 *
 * The name of a type cannot stand in a value:
 *
 *  - in the arguments of `Literal[...]`, which are values and not types:
 *    `Literal["Home"]`, `typing.Literal[Color.RED]`;
 *  - in the metadata of `Annotated[T, ...]`, which are all arguments after
 *    the first: `Annotated[str, "Home"]`, `Annotated[str, Field(alias="x")]`;
 *  - in a string literal, unless the language reads a quoted name as the
 *    name. `sameType` gives the answer: it tells if `"T"` and `T` are one
 *    type. In Python `"Home"` is the forward reference to `Home`, so the
 *    quote characters are ignored there and the name can stand in the
 *    quoted text. In TypeScript `'Home'` is the type of one string value.
 *
 * A form is one of the two only when no snapshot declares a type of that
 * name (`declares`): a `Literal[T]` of the SDK is a generic as all others.
 * The form has its name with or without a module path (`typing.Literal`),
 * and white space can stand between the name and its bracket.
 *
 * A value can contain each character. In a value, a quote character always
 * opens a string literal, and the brackets in that string literal open and
 * close nothing: `Literal["a]", "Home"]` is one form with two values. A
 * closing bracket closes only the bracket pair that it belongs to.
 */
function typePositions(
  text: string,
  sameType: (oldText: string, newText: string) => boolean,
  declares: (name: string) => boolean,
): boolean[] {
  const positions = Array.from({ length: text.length }, () => true);
  // One frame for each open bracket: `closing` is the character that closes
  // it, and `value` tells if its content is a value.
  const frames: { closing: string; value: boolean; annotated: boolean }[] = [];
  const inValue = (): boolean => frames.some((frame) => frame.value);
  // A quoted name is the name of a type in this language (a forward
  // reference), or it is a value.
  const quotedNameIsName = sameType('"T"', 'T');
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    // A string literal is a value in a value form, and in a language whose
    // quoted names are values. In the two cases no name can stand in it.
    const isValue = (char === '"' || char === "'") && (inValue() || !quotedNameIsName);
    const end = isValue ? stringLiteralEnd(text, i, inValue()) : undefined;
    if (end !== undefined) {
      positions.fill(false, i, end);
      i = end - 1;
      continue;
    }
    const closing = BRACKETS.get(char);
    if (closing !== undefined) {
      const form = char === '[' ? nameBefore(text, i) : '';
      const typingForm = form !== '' && !declares(form);
      frames.push({
        closing,
        value: typingForm && form === LITERAL_FORM,
        annotated: typingForm && form === ANNOTATED_FORM,
      });
    } else if (char === frames.at(-1)?.closing) {
      // The `>` of an arrow (`=>`, `->`) closes no bracket.
      if (!(char === '>' && (text[i - 1] === '=' || text[i - 1] === '-'))) frames.pop();
    } else if (char === ',') {
      // The first argument of `Annotated[T, ...]` is the type. All arguments after it are values.
      const frame = frames.at(-1);
      if (frame?.annotated) frame.value = true;
    }
    positions[i] = !inValue();
  }
  return positions;
}

/** White space, which can stand between the name of a form and its bracket. */
const WHITE_SPACE = /\s/;

/** Returns the name immediately before index `at` of a text, without its
 *  module path: `Literal` for the `[` of `typing.Literal[`. White space
 *  between the name and `at` is ignored. Returns an empty text when no name
 *  is there. */
function nameBefore(text: string, at: number): string {
  let end = at;
  while (end > 0 && WHITE_SPACE.test(text[end - 1])) end--;
  let start = end;
  while (start > 0 && IDENTIFIER_CHARACTER.test(text[start - 1])) start--;
  return text.slice(start, end);
}

/** Returns the index after the string literal that opens at `start`.
 *  Returns undefined when the quote character there opens no string literal:
 *  it has no partner, or the run between the two has type syntax
 *  (`TYPE_SYNTAX`). With `inValue`, the quote character stands in a value,
 *  where it always opens a string literal: the run can have each character. */
function stringLiteralEnd(text: string, start: number, inValue: boolean): number | undefined {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === quote) return !inValue && TYPE_SYNTAX.test(text.slice(start + 1, i)) ? undefined : i + 1;
  }
  return undefined;
}

/**
 * Whether the enum `newType` has every value the enum `oldType` had;
 * undefined when neither name is an enum with a value, "no" when only one
 * is. The members' names are not compared: they are each language's own
 * spelling of the value.
 */
function enumKeepsEveryValue(oldType: string, newType: string, context: ParameterTypeContext): boolean | undefined {
  const { localNames } = context;
  const oldValues = enumValues(declaredFor(oldType, localNames?.baseline, context.baselineTypes), oldType);
  const newValues = enumValues(declaredFor(newType, localNames?.candidate, context.candidateTypes), newType);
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
 *  before, between and after them. With `isName`, an occurrence is a cut only
 *  when `isName` gives `true` for its index: the caller tells where the name
 *  of a type can stand (`typePositions`). */
function piecesAround(text: string, name: string, isName?: (at: number) => boolean): string[] {
  const pieces: string[] = [];
  let piece = '';
  let from = 0;
  // An empty name occurs everywhere and names nothing: the text is one piece.
  for (let at = name === '' ? -1 : text.indexOf(name); at !== -1; at = text.indexOf(name, from)) {
    const end = at + name.length;
    const wholeWord =
      !(at > 0 && IDENTIFIER_CHARACTER.test(text[at - 1])) &&
      !(end < text.length && IDENTIFIER_CHARACTER.test(text[end])) &&
      (isName?.(at) ?? true);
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
  /** Set where the walk is asked on behalf of code that reads the value
   *  (`keepsWhatWasRead`): what weighs two object types there, in place of
   *  `fieldsAccept`. The value is then the new SDK's and what takes it the
   *  old SDK's, so `oldTypes` is the candidate's and `newTypes` the
   *  baseline's. */
  read?: (handed: string, expected: string) => boolean | undefined;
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
    const declared = declaredFor(member.text, member.names, types);
    if (declared === types && read.has(member.text)) continue;
    const alias = aliasText(declared, member.text);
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

/** Declared types that declare nothing. */
const NO_TYPES: TypeLookup = { get: () => undefined };

/**
 * Where a name is looked up among a snapshot's declared types: nowhere, when
 * the symbol its text stands in lists it as local (`names`). Such a name is
 * the SDK's own without being the type a snapshot declares under it: a type
 * parameter `Options` has none of the fields of an exported
 * `interface Options`, is no member of an enum of that name, and does not
 * stand for what a type alias of that name stands for. Two lists that agree
 * on the name say it stayed what it was, not that it is that type.
 *
 * Every reader that takes a name for a declared type asks here: `fieldsOf`,
 * `enumAccepts`, `membersBehindAliases` and, for a field callers supply,
 * `enumKeepsEveryValue`. `declaredAlike` does not: it weighs nothing by the
 * declaration, and only asks more of a name both snapshots declare.
 */
function declaredFor(name: string, names: unknown, types: TypeLookup): TypeLookup {
  return localText(names, name) === undefined ? types : NO_TYPES;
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
  const oldValues = recordedEnumMembers(declaredFor(oldMember, context.oldNames, context.oldTypes), oldMember);
  const newValues = recordedEnumMembers(declaredFor(newMember, context.newNames, context.newTypes), newMember);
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
 *
 * Where the walk is asked on behalf of code that reads the value
 * (`ShapeContext.read`), the two are weighed by that question instead: a
 * reader does not mind a field it never read, and minds a wider one.
 */
function fieldsAccept(oldType: string, newType: string, context: ShapeContext): boolean | undefined {
  if (context.read !== undefined) return context.read(oldType, newType);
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
 * A name those list as local is no declared type (`declaredFor`).
 */
function fieldsOf(member: string, types: TypeLookup, names: unknown): ReadonlyMap<string, RecordedMember> | undefined {
  const inPlace = objectTypeMembers(member);
  if (inPlace === undefined) return recordedMembers(declaredFor(member, names, types), member);
  if (names === undefined) return inPlace;
  return new Map([...inPlace].map(([name, field]) => [name, { ...field, localNames: names }]));
}

// ---------------------------------------------------------------------------
// A value callers read
// ---------------------------------------------------------------------------

/** What `keepsWhatWasRead` reads beside the two types. */
export interface ReadTypeContext {
  /** `CompatPolicyHints.parameterTypesAreStructural` of the policy the diff
   *  runs under, as it stands: `true` reads a field's two type texts by
   *  shape, anything else by the types they name. */
  structural: unknown;
  /** The baseline's declared types as the diff compares them. The fields a
   *  reader may have read on a type are the ones this lists for it: a field
   *  a scope leaves out of the comparison is none the new type has to keep. */
  baselineTypes: DeclaredTypes;
  /** The whole baseline's declared types, where the compared one is a part
   *  of it: where a type alias or an enum an old type text names is looked
   *  up. */
  wholeBaselineTypes: DeclaredTypes;
  /** The candidate's declared types: what a reader is handed now. */
  candidateTypes: DeclaredTypes;
  /** Whether the differ reads two type texts of one member as one type: the
   *  comparison the classifier makes of a field that changed in place, which
   *  knows the spellings a language has for one type. */
  sameType: (oldText: string, newText: string) => boolean;
  /** Whether a field the builder of its type may leave out (`optional:
   *  true`) is one a reader may find missing, with nothing in the field's
   *  type text to say so. */
  leftOutReadsAsAbsent: boolean;
}

/**
 * Does a value of `newType` still hand a reader everything it read on a value
 * of `oldType`? Asked of the two types a schema fork names, before the
 * differ credits a `return_type_changed` or a `field_type_changed` between
 * them as the swap of one type's name for another's.
 *
 * The fork rule answers by the fields' names: the new type has every field
 * of the old one. A reader reads a field for its type as well. With
 * `get(): Promise<Pet>` retyped to a new `PetRecord { id: string; name:
 * string | number }`, `pet.name` is still there and
 * `const name: string = pet.name` no longer compiles. So the new type keeps
 * what was read when, for each field the baseline lists for the old type
 * (`ReadTypeContext.baselineTypes`),
 *
 *  - it has a field of that name,
 *  - which a reader may not newly find missing: not one the old type
 *    required and the new one lets its builder leave out, where that is what
 *    `optional` says (`leftOutReadsAsAbsent`), and
 *  - whose type hands back nothing the old field's type did not: every value
 *    of the new field's type is a value of the old field's type.
 *
 * The new type may add fields, required or not, and require what the old one
 * let a builder leave out: a reader meets neither.
 *
 * The last point is read from the two fields' type texts, the resolved ones
 * where both snapshots record the field's optionality, as the classifier
 * compares them:
 *
 *  - Two texts the differ reads as one type (`sameType`) are one type. What
 *    changed of a type under one name is reported on its own lines.
 *  - **By shape, where parameter types are structural** (`structural: true`;
 *    TypeScript). The two texts are asked what a retyped parameter's are
 *    (`acceptsByShape`), with the two sides exchanged: each member of the
 *    new field's union has to be one a member of the old field's union
 *    takes, read through an array, a promise or a collection, a type alias
 *    recorded by its text and an object type written in place. `name:
 *    string` → `string | number` hands back a `number` nothing took;
 *    `string | number` → `string` hands back less than before, and is kept.
 *    Two object types are asked this question in turn, and not `fieldsAccept`
 *    the other way around, which would ask the old type for every field the
 *    new one adds.
 *  - **By the types they name, anywhere else.** The two texts are one text
 *    with a type's name swapped, and of the two types the new one keeps what
 *    was read on the old one, asked in turn (`namedTypesHandBack`). No text
 *    is read for what it holds beyond that: these languages have no one
 *    reader of a union, so `name: str` → `name: str | int` is not kept, and
 *    neither is the reverse.
 *
 * Two enums of different names are two types to a reader under either rule,
 * whatever their values: code that compares the field with a member of the
 * old enum does not compile against the new one, or no longer matches.
 *
 * Where the snapshots do not say, the answer is no: a kept field whose type
 * text is not a text, two texts that differ and name a type neither snapshot
 * lists a field for, the SDK's own generic around the name, a function type
 * that changed, an old type with members no field lists (an index signature)
 * that the new type does not record alike. A member that carries no type at
 * all on either side is compared by its name alone, as the classifier
 * compares it.
 *
 * Each pair of types is asked once however many fields lead to it, and a
 * pair that leads back to itself (`Tree.children: Tree[]` →
 * `TreeRecord.children: TreeRecord[]`) is taken to hold while its fields are
 * weighed.
 */
export function keepsWhatWasRead(oldType: unknown, newType: unknown, context: ReadTypeContext): boolean {
  if (typeof oldType !== 'string' || typeof newType !== 'string') return false;
  const walk: ReadWalk = { context, asked: new Set([JSON.stringify([oldType, newType])]) };
  if (context.structural === true) {
    // The shape rule, the other way around: the value is what the new SDK
    // hands back, and what takes it is the code written for the old one.
    walk.shape = {
      oldTypes: context.candidateTypes,
      newTypes: context.wholeBaselineTypes,
      // A field's two texts are read with no list of their own here. What
      // they name is: a type alias's text and a declared type are read under
      // the names their symbols list, as everywhere.
      oldNames: undefined,
      newNames: undefined,
      scopes: new Map(),
      verdicts: new Map(),
      open: new Set(),
      assumed: new Set(),
      settledYes: [],
      fields: new Map(),
      read: (handed, expected) => fieldsHandBack(expected, handed, walk),
    };
  }
  return fieldsHandBack(oldType, newType, walk) === true;
}

/** One question of `keepsWhatWasRead`, as it goes from type to type. */
interface ReadWalk {
  context: ReadTypeContext;
  /** Where two type texts are read by shape: the walk a retyped parameter is
   *  weighed by, which settles each pair of union members once and takes a
   *  pair that is being weighed to hold. */
  shape?: ShapeContext;
  /** Where they are read by the types they name: the pairs of types asked so
   *  far. A "no" ends the whole question where it is found, so a pair met
   *  again either held or is being asked further up, where it holds unless
   *  one of its fields says otherwise. */
  asked: Set<string>;
}

/** A member of a type, as a reader meets it. Each key is as the snapshot
 *  records it: a text or an optionality that is not one says nothing. */
interface ReadMember {
  /** Whether the member carries a type at all (`typeRef`). */
  typed: boolean;
  /** The type text every baseline holds (`typeRef.name`). */
  text: unknown;
  /** The checker's reading of it, where the snapshot records one beside the
   *  text (`resolvedType`). */
  resolved: unknown;
  optional: unknown;
  /** Whether the member is a class's property. Its optionality is recorded
   *  nowhere: its type text says when it may be missing (`p?: T` is recorded
   *  as `T | undefined`). */
  ofClass: boolean;
}

/** What a reader finds where an optional member was left out, in the one
 *  language whose texts are read by shape. */
const LEFT_OUT = 'undefined';

/**
 * The object type `newType` hands a reader what `oldType` did: it has every
 * field the old type lists, each handing back what the old one did
 * (`memberHandsBack`), and it records the members no field lists as the old
 * type did. Undefined when neither is a type whose fields are listed (see
 * `membersRead`), which leaves the two to be read as texts; "no" when only
 * one is.
 *
 * One text on both sides is one type here, whatever the two snapshots record
 * under it: its own changes are reported on their own lines, and a fork is
 * not asked about them a second time.
 */
function fieldsHandBack(oldType: string, newType: string, walk: ReadWalk): boolean | undefined {
  if (oldType === newType) return true;
  const { context } = walk;
  const writtenInPlace = walk.shape !== undefined;
  const oldMembers = membersRead(oldType, context.baselineTypes, writtenInPlace);
  const newMembers = membersRead(newType, context.candidateTypes, writtenInPlace);
  if (oldMembers === undefined && newMembers === undefined) return undefined;
  if (oldMembers === undefined || newMembers === undefined) return false;
  if (!keepsUnlistedMembers(oldType, newType, context)) return false;
  // The fork rule pairs two fields by their names in lower case; a field of
  // the very same name is preferred where the new type has one.
  const inLowerCase = new Map<string, ReadMember>();
  for (const [name, member] of newMembers) {
    if (!inLowerCase.has(name.toLowerCase())) inLowerCase.set(name.toLowerCase(), member);
  }
  for (const [name, oldMember] of oldMembers) {
    const newMember = newMembers.get(name) ?? inLowerCase.get(name.toLowerCase());
    if (newMember === undefined || !memberHandsBack(oldMember, newMember, walk)) return false;
  }
  return true;
}

/**
 * The fields a reader may read on a type, by each one's own name: an object
 * type written in place, read from its text where texts are read by shape
 * (`objectTypeMembers`), or the `field` and `property` symbols a snapshot
 * lists for a declared type, which is the reading the fork rule compares two
 * types by. Undefined for anything else, and for a type that lists no field:
 * the fork rule has nothing to compare there either.
 *
 * Unlike `recordedMembers`, this asks nothing of how the type is recorded. A
 * class, a type of a snapshot written before `optional` and a type with an
 * index signature all list the fields a reader reads, each with its type
 * text, which is all the question needs.
 */
function membersRead(
  typeText: string,
  types: TypeLookup,
  writtenInPlace: boolean,
): ReadonlyMap<string, ReadMember> | undefined {
  const members = new Map<string, ReadMember>();
  const written = writtenInPlace ? objectTypeMembers(typeText) : undefined;
  if (written !== undefined) {
    for (const [name, { type, optional }] of written) {
      members.set(name, { typed: true, text: type, resolved: undefined, optional, ofClass: false });
    }
    return members.size > 0 ? members : undefined;
  }
  for (const symbol of types.get(typeText)?.members ?? []) {
    if (typeof symbol.fqName !== 'string') continue;
    const name = symbol.fqName.slice(symbol.fqName.lastIndexOf('.') + 1);
    // A second symbol of a name (a snapshot put together by hand) adds
    // nothing, as a second type symbol does not.
    if (members.has(name)) continue;
    const typeRef: unknown = symbol.typeRef;
    members.set(name, {
      typed: Boolean(typeRef),
      text: typeof typeRef === 'object' && typeRef !== null ? (typeRef as { name?: unknown }).name : undefined,
      resolved: symbol.resolvedType,
      optional: symbol.optional,
      ofClass: symbol.kind === 'property',
    });
  }
  return members.size > 0 ? members : undefined;
}

/**
 * Whether the new type records the members no field lists as the old type
 * did: an index signature a reader reads any key through, a call signature
 * it calls the value by (`unlistedMembers`). An old type that has none, or
 * does not say, asks nothing; one that has some asks the new type for the
 * same texts, and one that does not record them cannot be compared.
 */
function keepsUnlistedMembers(oldType: string, newType: string, context: ReadTypeContext): boolean {
  const oldSymbol = context.baselineTypes.get(oldType)?.symbol;
  if (oldSymbol?.hasUnlistedMembers !== true) return true;
  const newSymbol = context.candidateTypes.get(newType)?.symbol;
  const oldTexts: unknown = oldSymbol.unlistedMembers;
  const newTexts: unknown = newSymbol?.unlistedMembers;
  if (newSymbol?.hasUnlistedMembers !== true || !Array.isArray(oldTexts) || !Array.isArray(newTexts)) return false;
  return (
    oldTexts.length > 0 && oldTexts.length === newTexts.length && oldTexts.every((text, i) => text === newTexts[i])
  );
}

/**
 * Whether a field the new type keeps hands a reader what the old field did:
 * a type the old field's type takes, and no value that is newly missing.
 *
 * The two types are compared by the texts the classifier compares a field
 * that changed in place by: the resolved ones when both snapshots record the
 * field's optionality, `typeRef.name` otherwise, and only when both members
 * carry a type.
 *
 * A field is newly missing when the old type required it and the new one
 * lets its builder leave it out, where a reader then finds no value
 * (`leftOutReadsAsAbsent`). Optionality is read only where both snapshots
 * say the field's: as `true` or `false`, or for a class's property in its
 * type text, where it is all there is to say. A field that records none (one
 * of a baseline written before the key) does not say it was required. Read
 * by shape, leaving a member out comes to one more member of its union
 * (`LEFT_OUT`), on either side: `name: string` → `name?: string` hands back
 * an `undefined` nothing took, `name: string | undefined` → `name?: string`
 * and `name?: string` → `name: string | undefined` hand back what there was.
 * Read by name there is no union to add it to, so a field that is newly left
 * out is refused as it stands.
 */
function memberHandsBack(oldMember: ReadMember, newMember: ReadMember, walk: ReadWalk): boolean {
  const says = (member: ReadMember): boolean => typeof member.optional === 'boolean' || member.ofClass;
  const recorded = says(oldMember) && says(newMember);
  const leftOut = (member: ReadMember): boolean =>
    walk.context.leftOutReadsAsAbsent && recorded && member.optional === true;
  const newlyLeftOut = leftOut(newMember) && !leftOut(oldMember);
  if (!oldMember.typed || !newMember.typed) return !newlyLeftOut;
  const resolved = oldMember.optional !== undefined && newMember.optional !== undefined;
  const textOf = (member: ReadMember): unknown =>
    resolved && typeof member.resolved === 'string' ? member.resolved : member.text;
  const oldText = textOf(oldMember);
  const newText = textOf(newMember);
  if (typeof oldText !== 'string' || typeof newText !== 'string') return false;
  const sameType = oldText === newText || walk.context.sameType(oldText, newText);
  if (walk.shape === undefined) return !newlyLeftOut && (sameType || namedTypesHandBack(oldText, newText, walk));
  if (sameType && !newlyLeftOut) return true;
  const { shape } = walk;
  return membersAccept(
    withLeftOut(membersBehindAliases(unionMembers(newText), shape.oldNames, shape.oldTypes), leftOut(newMember)),
    withLeftOut(membersBehindAliases(unionMembers(oldText), shape.newNames, shape.newTypes), leftOut(oldMember)),
    shape,
  );
}

function withLeftOut(members: UnionMember[] | undefined, leftOut: boolean): UnionMember[] | undefined {
  if (members === undefined || !leftOut || members.some((member) => member.text === LEFT_OUT)) return members;
  return [...members, { text: LEFT_OUT, names: undefined }];
}

/**
 * Two type texts that differ, read by the types they name: where a value is
 * accepted by the type it was declared as, no text is read for what it
 * holds. The new one hands back what the old one did when
 *
 *  - the two are one text with a type's name swapped (`swappedTypes`),
 *    between a type the baseline lists fields for and one the candidate
 *    lists fields for. `home: Home` → `home: HomeB` is, and so are
 *    `list[Home]` → `list[HomeB]`, `[]Home` → `[]HomeB` and
 *    `Optional[Home]` → `HomeB | None`; `Home` → `list[HomeB]` hands the
 *    reader a list, and `Home` → `HomeB | None` a value that may be missing;
 *  - and of the two types, the new one keeps what was read on the old one
 *    (`fieldsHandBack`), each pair asked once.
 *
 * What stands around the name is not weighed, as it is not for the two texts
 * of the retype itself.
 *
 * Two names neither snapshot lists a field for cannot be compared: two
 * primitives (`str` → `int`, `str` → `str | int`), and two enums, which are
 * two types whatever their values.
 */
function namedTypesHandBack(oldText: string, newText: string, walk: ReadWalk): boolean {
  const { context } = walk;
  const listsFields = (types: TypeLookup) => (name: string) => (types.get(name)?.members.length ?? 0) > 0;
  // The first pair gives the answer, as before. The walk asks no second pair.
  const [swapped] = swappedTypes(
    oldText,
    newText,
    listsFields(context.baselineTypes),
    listsFields(context.candidateTypes),
    context.sameType,
    context.sameType,
  );
  if (swapped === undefined) return false;
  const pair = JSON.stringify(swapped);
  if (walk.asked.has(pair)) return true;
  walk.asked.add(pair);
  return fieldsHandBack(swapped[0], swapped[1], walk) === true;
}
