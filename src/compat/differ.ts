/**
 * Compatibility diff engine.
 *
 * Compares two API surfaces (or compat snapshots) and produces classified
 * changes with policy-aware severity, provenance, and conceptual change IDs.
 *
 * This replaces the previous unclassified diff engine with a richer model
 * that supports cross-language severity analysis and approval matching.
 */

import type { ApiSurface, ApiMethod, LanguageHints, DiffResult, Violation, Addition } from './types.js';
import type { CompatSnapshot, CompatSymbol, LanguageId } from './ir.js';
import type { CompatPolicyHints } from './policy.js';
import type { ClassifiedChange, ClassificationResult } from './classify.js';
import {
  canonicalUnionMembers,
  classifySymbolChanges,
  classifyAddedSymbol,
  classifyFieldMadeOptional,
  classifyFieldRequirednessIncrease,
  summarizeChanges,
} from './classify.js';
import { NAMED_TYPE_RE, typeExistsInSurface } from './language-hints.js';
import {
  admitSameAbsentValues,
  bareTypeName,
  genericWrapperOf,
  handsBackItsArgument,
  namesWithArguments,
  typeNamesIn,
} from './type-names.js';
import {
  certainOutputTypes,
  declaredTypes,
  declaresSupertype,
  inputTypes,
  isModelConstructor,
  isObjectAlias,
  isRecordedByNameOnly,
  outputTypes,
} from './type-graph.js';
import type { DeclaredTypes } from './type-graph.js';
import { acceptsEveryValue, keepsWhatWasRead, takesSuppliedValues } from './parameter-types.js';
import { withOneNameForEachSymbolKey } from './symbol-key-names.js';
import { codeSpan } from '../utils/markdown.js';
import type {
  LocalNamesOfBoth,
  ParameterTypeAcceptance,
  ParameterTypeContext,
  ReadTypeContext,
} from './parameter-types.js';

export {
  specDerivedNames,
  specDerivedFieldPaths,
  specDerivedMethodPaths,
  specDerivedHttpKeys,
  specDerivedEnumValues,
  filterSurface,
} from './spec-filter.js';

// ---------------------------------------------------------------------------
// New: CompatSnapshot-based diff
// ---------------------------------------------------------------------------

/** Result of diffing two compat snapshots. */
export interface CompatDiffResult {
  changes: ClassifiedChange[];
  summary: ClassificationResult['summary'];
}

/** What `diffSnapshots` may be told beside the two snapshots. */
export interface SnapshotDiffContext {
  /**
   * The baseline SDK's whole snapshot, when `baseline` is a part of it (the
   * symbols a spec derives, as `oagen verify` scopes it). The scoped part is
   * still what is compared, and a type it leaves out stays outside the
   * check. The whole one says which of the compared types the SDK's callers
   * build (a method the scope leaves out still takes its options) and which
   * fields the SDK already has, so a field the scope left out of the baseline
   * is not taken for one the candidate added as required. It also says what
   * the old type of a compared method's parameter takes: a retyped parameter
   * is weighed against that type as the SDK declares it, the fields the
   * scope leaves out included, since callers pass those as well.
   */
  unscopedBaseline?: CompatSnapshot;
}

/**
 * Diff two compat snapshots, producing classified changes with
 * policy-aware severity.
 */
export function diffSnapshots(
  recordedBaseline: CompatSnapshot,
  recordedCandidate: CompatSnapshot,
  policy?: CompatPolicyHints,
  context?: SnapshotDiffContext,
): CompatDiffResult {
  // A snapshot from an older extractor has another name for a member that a symbol keys.
  [recordedBaseline, recordedCandidate, context] = withOneNameForEachSymbolKey(
    recordedBaseline,
    recordedCandidate,
    context,
  );
  const effectivePolicy = policy ?? recordedBaseline.policies;
  const changes: ClassifiedChange[] = [];

  // What each snapshot says about its types, as recorded. The types callers
  // build are the baseline's: the callers that exist today call its
  // callables, with values of the types those take. A type only the
  // candidate takes (a new method's options, an existing response type a new
  // method now accepts) has no caller yet that a new required field breaks.
  const baselineTypes = declaredTypes(recordedBaseline);
  const candidateTypes = declaredTypes(recordedCandidate);
  // The types of the baseline SDK as a whole, where the compared baseline is
  // a part of it.
  const wholeBaselineTypes = context?.unscopedBaseline ? declaredTypes(context.unscopedBaseline) : baselineTypes;
  const takenBy = inputTypes(context?.unscopedBaseline ?? recordedBaseline, wholeBaselineTypes);
  // The fields the SDK has today, where the compared baseline is a part of it.
  const fieldsOutOfScope = context?.unscopedBaseline
    ? new Set(context.unscopedBaseline.symbols.map((sym) => sym.fqName))
    : undefined;

  // The members of a type alias are compared only when both snapshots
  // record them (see `comparableSymbols`). Everything below reads these.
  const baseline = { ...recordedBaseline, symbols: comparableSymbols(recordedBaseline, baselineTypes, candidateTypes) };
  const candidate = {
    ...recordedCandidate,
    symbols: comparableSymbols(recordedCandidate, candidateTypes, baselineTypes),
  };

  // Build set of service wrapper fqNames from both snapshots so we can
  // suppress constructor noise — users never instantiate service classes
  // directly, so their constructor changes are not public-API breaking.
  const serviceAccessors = new Set<string>();
  for (const sym of baseline.symbols) {
    if (sym.kind === 'service_accessor') serviceAccessors.add(sym.fqName);
  }
  for (const sym of candidate.symbols) {
    if (sym.kind === 'service_accessor') serviceAccessors.add(sym.fqName);
  }

  // Index candidate symbols by ID and fqName for lookup
  const candById = new Map<string, CompatSymbol>();
  const candByFqName = new Map<string, CompatSymbol>();
  for (const sym of candidate.symbols) {
    candById.set(sym.id, sym);
    candByFqName.set(sym.fqName, sym);
  }

  // Index baseline symbols by fqName
  const baseByFqName = new Set<string>();
  for (const sym of baseline.symbols) {
    baseByFqName.add(sym.fqName);
  }

  // A field callers must now supply: required in the candidate, on a type
  // the baseline's callers build, in a part of it that keeps the field and
  // leaves it required (an `Omit<Owner, 'ownerId'>` takes no `ownerId`, a
  // `Partial<Owner>` requires none). Returns the callable that takes the type.
  // Asked of a field the baseline lacks and of one it records as optional;
  // a snapshot that does not record a field's optionality (an older one, an
  // extractor that cannot tell) never has `optional: false` or `true`, so it
  // neither raises nor answers the question. Nor does a compared baseline
  // that lacks the owning type (a type that is new, or one the scope leaves
  // out, whose fields are outside the check whoever takes it) or records it
  // by name only: what it does not list, it does not say was missing.
  const requiredOfCallers = (field: CompatSymbol, owner: string | undefined): string | undefined => {
    if (field.kind !== 'field' || field.optional !== false || owner === undefined) return undefined;
    const compared = baselineTypes.get(owner);
    return compared !== undefined && !isRecordedByNameOnly(compared) ? takenBy.requiredMember(field) : undefined;
  };

  // The fields a reader may newly find missing with nothing in their type
  // text to say so (see `retypeKeepsAbsence`): required in the baseline and
  // optional in the candidate, where the candidate's language reads a field
  // that was left out as a value that is not there, and something may read
  // the field at all.
  const newlyLeftOut = new Set<string>();
  const leftOutReadsAsAbsent = OPTIONAL_FIELDS_READ_AS_ABSENT.has(recordedCandidate.source?.language);
  // What the baseline SDK hands its callers, read from the whole of it as
  // `takenBy` is: the readers that exist today read what it returns. Walked
  // only when a field turns optional.
  let handedTo: ReturnType<typeof outputTypes> | undefined;
  // A field of a type callers only build: one they supply (`takenBy`), and
  // nothing hands back to them as a member that is there (`outputTypes`). It
  // has no reader to find it missing, and a field its builders may now leave
  // out takes nothing from what they pass.
  const isOnlyBuilt = (field: CompatSymbol): boolean => {
    if (takenBy.member(field) === undefined) return false;
    handedTo ??= outputTypes(context?.unscopedBaseline ?? recordedBaseline, wholeBaselineTypes);
    return handedTo.requiredMember(field) === undefined;
  };
  // What the baseline SDK is seen to hand its callers (`certainOutputTypes`),
  // read from the whole of it as `handedTo` is, and walked as late. Where
  // `handedTo` takes a type for read unless it is shown to be built only,
  // this one holds the types the snapshot shows a reader of.
  let seenHandedTo: ReturnType<typeof certainOutputTypes> | undefined;
  // The callable or property through which callers read a field as one that
  // is there: its type is what a callable returns, the type of a class's
  // property, what a callback the SDK takes is handed, or a type one of
  // those is built from, in a part that keeps the field and leaves it as
  // required as its type declares it (an `Omit<Pet, 'name'>` hands no
  // `name`, a `Partial<Pet>` none that is sure to be there).
  const readThrough = (field: CompatSymbol): string | undefined => {
    // The candidate is asked one thing: whether a type the field's owner is
    // handed out amid (`Pet & Named`) still requires a member of its name.
    seenHandedTo ??= certainOutputTypes(
      context?.unscopedBaseline ?? recordedBaseline,
      wholeBaselineTypes,
      candidateTypes,
    );
    return seenHandedTo.requiredMember(field);
  };

  // What the two sides of each retype list as the SDK's own names, for the
  // passes that weigh the retype: the two parameters, or the two fields. A
  // change names its callable by `fqName`, which every overload shares.
  const retypedNames = new Map<ClassifiedChange, LocalNamesOfBoth>();

  // The changes of the constructor of each model, with the model and the
  // constructor of the candidate that they come from (see
  // `dropRepeatedConstructorRows`).
  const constructorRows = new Map<ClassifiedChange, ModelConstructor>();

  // Compare each baseline symbol against candidate
  for (const baseSym of baseline.symbols) {
    if (isServiceWrapperConstructor(baseSym, serviceAccessors)) continue;
    const candSym = candById.get(baseSym.id) ?? candByFqName.get(baseSym.fqName);
    // The constructor of a model is compared where both snapshots record
    // its parameters. A snapshot without them does not say that the model
    // has no constructor: it was written before a model's constructor
    // carried parameters, or its extractor could not read the constructor
    // whole (`ApiInterface.constructorParams`). So a constructor that only
    // the baseline records is not reported as removed.
    const modelConstructor = isModelConstructor(baseSym, baselineTypes) ? baseSym.ownerFqName : undefined;
    if (modelConstructor !== undefined && !Array.isArray(candSym?.parameters)) continue;
    const found = classifySymbolChanges(baseSym, candSym, effectivePolicy, baseline.source.language);
    if (modelConstructor !== undefined && candSym !== undefined) {
      for (const change of found) constructorRows.set(change, { model: modelConstructor, constructor: candSym });
    }
    for (const change of found) {
      if (change.category === 'parameter_type_narrowed') {
        retypedNames.set(change, {
          baseline: parameterLocalNames(baseSym, change.old),
          candidate: parameterLocalNames(candSym, change.new),
        });
      } else if (change.category === 'field_type_changed') {
        retypedNames.set(change, { baseline: baseSym.localNames, candidate: candSym?.localNames });
      }
    }
    changes.push(...found);
    // Optional → required, on a type callers build. On a type they only read
    // it is not reported: a reader of the field still finds it.
    if (candSym && baseSym.kind === 'field' && baseSym.optional === true) {
      const callable = requiredOfCallers(candSym, baseSym.ownerFqName);
      if (callable !== undefined) changes.push(classifyFieldRequirednessIncrease(candSym, baseSym, callable));
    }
    // Required → optional, where a field that is left out reads as a value
    // that is not there. A snapshot that records no optionality for the
    // field has neither `false` nor `true` here, and says nothing.
    if (leftOutReadsAsAbsent && candSym?.kind === 'field' && baseSym.kind === 'field') {
      if (baseSym.optional === false && candSym.optional === true) {
        // On a type the baseline's callers are seen to read, the field is
        // one they may now find missing: `name: string` → `name?: string` on
        // the `Pet` that `get(): Promise<Pet>` returns breaks
        // `(await pets.get()).name.length`, as `name: string | undefined`
        // does. That spelling is a `field_type_changed` by its text, and so
        // is this one, once: a field that is retyped as well has its line
        // already. On a type callers only build the change takes nothing
        // from what they pass, and it is not reported.
        const handedBy = readThrough(baseSym);
        if (handedBy !== undefined && !found.some((change) => change.category === 'field_type_changed')) {
          changes.push(classifyFieldMadeOptional(baseSym, candSym, handedBy));
        }
        if (handedBy !== undefined || !isOnlyBuilt(baseSym)) newlyLeftOut.add(baseSym.fqName);
      }
    }
  }

  // Detect added symbols
  for (const candSym of candidate.symbols) {
    if (!baseByFqName.has(candSym.fqName)) {
      if (isServiceWrapperConstructor(candSym, serviceAccessors)) continue;
      // The constructor of a model that only the candidate records is not
      // reported as added, as one that only the baseline records is not
      // reported as removed.
      if (isModelConstructor(candSym, candidateTypes)) continue;
      // A required field on a type callers already build is not an addition
      // they can ignore: one change per field, the breaking one. A field of
      // a type that is itself new has no owner in the baseline to be taken,
      // and a field the baseline's scope left out is not new at all.
      const callable = fieldsOutOfScope?.has(candSym.fqName)
        ? undefined
        : requiredOfCallers(candSym, candSym.ownerFqName);
      changes.push(
        callable !== undefined
          ? classifyFieldRequirednessIncrease(candSym, undefined, callable)
          : classifyAddedSymbol(candSym),
      );
    }
  }

  // Two type texts are one type when the classifier reports no retype
  // between two members that have them. The classifier compares a field
  // that changed in place, and it knows the spellings that a language has
  // for one type. This is the one comparison for the two texts of a kept
  // field: for the code that supplies the field
  // (`retypeTakesSuppliedValues`) and for the code that reads it
  // (`forkKeepsWhatWasRead`). It also tells whether a parameter of a
  // model's constructor and the field of the parameter have one type.
  const sameType = (oldText: string, newText: string): boolean =>
    !classifySymbolChanges(
      memberOfType(oldText),
      memberOfType(newText),
      effectivePolicy,
      baseline.source.language,
    ).some((change) => change.category === 'field_type_changed');

  // One change of a member of a model is one report: the row of the field
  // stands, and the constructor does not report the same fact again.
  dropRepeatedConstructorRows(changes, constructorRows, sameType);
  // What the two snapshots say of the types a retype names. The old type is
  // read from the whole baseline: a field the scope leaves out of the
  // comparison is still one callers pass.
  const retypedTypes: ParameterTypeContext = {
    structural: (effectivePolicy as Partial<CompatPolicyHints> | null | undefined)?.parameterTypesAreStructural,
    baselineTypes: wholeBaselineTypes,
    candidateTypes,
    sameType,
    // The members of a union come from the reader that `sameType` uses,
    // for the same language. Thus the two cannot disagree.
    unionMembers: (typeText) => canonicalUnionMembers(typeText, baseline.source.language),
  };
  // The baseline fields callers supply, to tell them from the ones they only
  // read (see `retypeTakesSuppliedValues`): a field of a type a callable
  // takes, in a part of it that keeps the field.
  const suppliedFields = new Set<string>();
  for (const sym of baseline.symbols) {
    if ((sym.kind === 'field' || sym.kind === 'property') && takenBy.member(sym) !== undefined)
      suppliedFields.add(sym.fqName);
  }
  const supplied: SuppliedFields = {
    fields: suppliedFields,
    types: retypedTypes,
    localNames: retypedNames,
    verdicts: new Map(),
  };
  // What a schema fork is weighed with on behalf of the code that reads the
  // value (see `forkKeepsWhatWasRead`). A field nothing reads is one callers
  // supply and nothing hands back to them, in any part of its type: the walk
  // `isOnlyBuilt` reads, asked for a member that is handed back at all. A
  // reader of `Partial<Owner>` allows for a missing `pet`, and still reads
  // `pet.name` for the type it had.
  let baselineMembers: Map<string, CompatSymbol> | undefined;
  const read: ReadValues = {
    isNeverRead: (fieldName) => {
      if (!suppliedFields.has(fieldName)) return false;
      if (baselineMembers === undefined) {
        baselineMembers = new Map();
        for (const sym of baseline.symbols) {
          if ((sym.kind === 'field' || sym.kind === 'property') && !baselineMembers.has(sym.fqName)) {
            baselineMembers.set(sym.fqName, sym);
          }
        }
      }
      const field = baselineMembers.get(fieldName);
      handedTo ??= outputTypes(context?.unscopedBaseline ?? recordedBaseline, wholeBaselineTypes);
      return field !== undefined && handedTo.member(field) === undefined;
    },
    types: {
      structural: retypedTypes.structural,
      baselineTypes,
      wholeBaselineTypes,
      candidateTypes,
      sameType,
      leftOutReadsAsAbsent,
    },
    verdicts: new Map(),
  };

  // Post-pass: attach spec-level remediation hints when recognized upstream
  // patterns are detected. Currently flags the "schema fork" antipattern —
  // a path's response type was redirected to a brand-new schema whose field
  // set is a superset of the prior schema, which forces a breaking SDK
  // signature change instead of an additive field on the existing schema.
  detectForkedSchemas(changes, baseline, candidate, newlyLeftOut, supplied, read);

  // Post-pass: detect type and enum *renames* — cases where a baseline
  // symbol disappears and a structurally-equivalent symbol takes its place
  // in the candidate. These are reported as `symbol_removed` (breaking) by
  // the symbol-level walker because the fqName is gone, but consumer code
  // that uses the type's fields/methods or the enum's wire values continues
  // to work — only explicit type annotations and (in dotnet) un-aliased
  // enum class references actually need to migrate. Downgrade these to
  // soft-risk so CI gates default-pass while the change stays visible.
  //
  // Ordered after detectForkedSchemas so the fork detector's remediation
  // hint is preserved on the typed cases it owns; renames operate on
  // pure removals where no fork hint applies.
  const typeRenames = detectTypeRenames(changes, baseline, candidate);
  const enumRenames = detectEnumRenames(changes, baseline, candidate);
  // Transitive pass: when a typed field on a renamed parent points at an
  // alias type that has no extractable children of its own (common for
  // discriminated-union owner types — e.g. Go's `APIKeyWithValueOwner`,
  // generated alongside its parent type), the structural detector can't
  // pair them on its own. Use the recorded parent rename + the field
  // typeRefs to derive the secondary rename.
  inferTransitiveTypeRenames(typeRenames, baseline, candidate, changes);
  cascadeRenameDowngrades(
    changes,
    typeRenames,
    enumRenames,
    baseline,
    candidate,
    candidateTypes,
    supplied,
    newlyLeftOut,
    read,
  );

  // Post-pass: a parameter retyped to a type that still takes every argument
  // callers pass today. It reads the two type texts and what the snapshots
  // record about the types they name, and nothing of the renames above: a
  // parameter's old and new type are not a rename the other passes may use.
  creditAcceptedParameterTypes(changes, retypedTypes, retypedNames);

  return {
    changes,
    summary: summarizeChanges(changes),
  };
}

/**
 * The languages in which a field the builder of its type may leave out
 * (`optional: true`) is one a reader may find missing, with nothing in the
 * field's type text to say so: TypeScript, where `failure?: ErrorBody` is
 * recorded as `ErrorBody` and read as `ErrorBody | undefined`, and Elixir,
 * whose extractor takes the `| nil` out of a key's type and records it as the
 * field's optionality.
 *
 * Elsewhere `optional` says the field has a default (Python, PHP, Kotlin) or
 * an `omitempty` or `omitzero` tag (Go), and a reader gets a value as before. Where the
 * value itself may be missing there, the type text says so (`Optional[X]`,
 * `?X`, `X?`, `*X`), which is also what C#, Rust and Swift derive `optional`
 * from, and the text is compared.
 */
const OPTIONAL_FIELDS_READ_AS_ABSENT: ReadonlySet<LanguageId | undefined> = new Set<LanguageId>(['node', 'elixir']);

/**
 * Whether a retype changes nothing about when the value may be absent: the
 * question every rule asks before it credits a `return_type_changed` or a
 * `field_type_changed` as the swap of one type's name for another's.
 *
 * It changes nothing when
 *
 *  - the two type texts admit the same absent values (`admitSameAbsentValues`):
 *    `ErrorBody | undefined` → `ErrorBodyWithCode | undefined` and
 *    `Optional[ErrorBody]` → `ErrorBodyWithCode | None` do, `ErrorBody` →
 *    `ErrorBodyWithCode | null` and `ErrorBody | null` → `ErrorBodyWithCode`
 *    do not, and
 *  - the field is not one a reader may newly find missing with nothing in
 *    either text to say so (`newlyLeftOut`): `failure: ErrorBody` →
 *    `failure?: ErrorBodyWithCode` on a TypeScript interface. Only a field
 *    something may read is: one of a type callers only build (a callable
 *    takes it, and nothing hands it back to them) has no reader, and
 *    `create({ owner })` compiles as before when `owner` may be left out.
 *
 * A retype that changes either is more than a change of name. Code that
 * reads the value may no longer compile (`pet.failure.message` under
 * `strict`), and where the value may no longer be absent, code that passes
 * `null` for it no longer does. Without the retype the same change is a
 * `*_type_changed` that nothing downgrades, and the retype is not credited
 * beyond it.
 *
 * A field that stops being optional (`failure?: ErrorBody` → `failure:
 * ErrorBodyWithCode`) keeps the downgrade: a reader of it still compiles,
 * the differ reports nothing for that change on its own where callers only
 * read the field, and a `field_requiredness_increased` where they build it.
 */
function retypeKeepsAbsence(change: ClassifiedChange, newlyLeftOut: ReadonlySet<string>): boolean {
  if (change.category === 'return_type_changed') {
    return admitSameAbsentValues(change.old.returnType ?? '', change.new.returnType ?? '');
  }
  return admitSameAbsentValues(change.old.type ?? '', change.new.type ?? '') && !newlyLeftOut.has(change.symbol);
}

/** The fields callers supply, and what is read to weigh a retype of one. */
interface SuppliedFields {
  /** The baseline fields callers supply (`fqName`): each field of a type a
   *  callable takes, in a part of it that keeps the field. A type both taken
   *  and returned counts as taken. */
  fields: ReadonlySet<string>;
  /** What the two snapshots say of the types a retype names, and the rule
   *  the policy asks for. */
  types: ParameterTypeContext;
  /** What the two fields of a retype list as the SDK's own names
   *  (`localNames`), by the change that reports the retype. */
  localNames: ReadonlyMap<ClassifiedChange, LocalNamesOfBoth>;
  /** The answer for each pair of type texts asked so far: a renamed type is
   *  the type of many fields, and each is asked by two passes. A pair read
   *  with the names a field lists is that field's own, and is not kept. */
  verdicts: Map<string, boolean>;
}

/**
 * Whether a retyped field still takes what callers supply for it: the second
 * question every rule asks before it credits a `field_type_changed` as the
 * swap of one type's name for another's, beside `retypeKeepsAbsence`.
 *
 * Each of those rules answers for code that reads the value: the new type
 * has every field of the old one (a schema fork, a rename), or says it is a
 * kind of it (a declared subtype). A field of a type a callable takes is
 * written too, and a new type's own fields say nothing of what it asks of a
 * writer. With `CreatePetOptions.owner: Owner` retyped to a new
 * `OwnerWithCode { code: string; name: string }`, a reader of `owner.name`
 * still compiles and `pets.create({ owner: { name: 'Rex' } })` does not.
 *
 * So on a field callers supply, the new type has to take what they supply
 * for the old one (`takesSuppliedValues`): by its shape where the language
 * accepts a value by its shape. Elsewhere the new type must require no field
 * that the old type did not require, and must keep each field under a type
 * that takes the values of the old field. A new type that only adds optional
 * fields keeps the downgrade. So does a new type that keeps a field under a
 * union with more members (`name: str` → `name: str | None`). A new type
 * does not keep the downgrade when it adds a required field, makes an
 * optional field required, keeps a field under a different type (`name: str`
 * → `name: int`), or does not record which of its fields are required. Such
 * a retype is not credited as a change of name.
 *
 * The declared-subtype rule is asked it as the other two are. Its
 * declaration says what a reader gets and nothing of what a writer may give,
 * so it used to credit no field callers supply; with the writer's half
 * answered here, a subtype that asks callers for no more (`interface
 * OwnerWithCode extends Owner { code?: string }`) is credited on such a
 * field whether the candidate adds it or the baseline had it.
 *
 * A field callers only read is not asked (a field of a type no callable
 * takes, or of a part that leaves the field out: `Omit<Options, 'owner'>`),
 * and neither is a return.
 *
 * The two texts are read with the names each field lists as the SDK's own
 * (`localNames`), as a parameter's are: in `owner: Local | Owner` retyped to
 * `Local | OwnerWithCode`, an unexported `Local` that changed is not taken
 * for one type because the other member was renamed.
 */
function retypeTakesSuppliedValues(change: ClassifiedChange, supplied: SuppliedFields): boolean {
  if (change.category !== 'field_type_changed' || !supplied.fields.has(change.symbol)) return true;
  const localNames = supplied.localNames.get(change);
  if (localNames?.baseline !== undefined || localNames?.candidate !== undefined) {
    return takesSuppliedValues(change.old.type, change.new.type, { ...supplied.types, localNames });
  }
  const pair = JSON.stringify([change.old.type, change.new.type]);
  let verdict = supplied.verdicts.get(pair);
  if (verdict === undefined) {
    verdict = takesSuppliedValues(change.old.type, change.new.type, supplied.types);
    supplied.verdicts.set(pair, verdict);
  }
  return verdict;
}

/** What a schema fork is weighed with on behalf of the code that reads the
 *  value. */
interface ReadValues {
  /** Whether nothing reads a baseline field (`fqName`): callers supply it,
   *  and nothing hands it back to them in any part of its type. */
  isNeverRead: (fieldName: string) => boolean;
  /** What the two snapshots say of the types a fork names, and how two type
   *  texts of one field are compared. */
  types: ReadTypeContext;
  /** The answer for each pair of types asked so far: a forked type is the
   *  type of many fields and returns, and each is asked by two passes. */
  verdicts: Map<string, boolean>;
}

/**
 * Whether the new type of a schema fork still hands a reader what it read on
 * the old one: the question the fork rule asks beside the two field sets,
 * before it credits a `return_type_changed` or a `field_type_changed` as the
 * swap of one type's name for another's.
 *
 * The fork rule compares the names of the two types' fields: the new type
 * has every field of the old one. A reader reads a field for its type too.
 * With `get(id: string): Promise<Pet>` retyped to a new
 * `PetRecord { id: string; name: string | number }`, `pet.name` is still
 * there, and `const name: string = pet.name` no longer compiles under
 * `strict`. So each field the new type keeps has to hand back a type the old
 * field's type takes (`keepsWhatWasRead`): the same type, or a narrower one
 * (`name: string | number` → `name: string`), or another type that keeps
 * what was read in turn (`data: Pet[]` → `data: PetRecord[]`, where
 * `PetRecord` adds fields to `Pet`). A kept field that is wider (`string` →
 * `string | number`, a union with a member more), of another type, or newly
 * optional where a reader then finds it missing, is more than a change of
 * name, and the fork is not credited: the change keeps its severity and gets
 * no hint, since adding the new fields to the old type instead would have
 * widened its field for the same readers.
 *
 * Asked of every return, and of every field something may read. A field of a
 * type callers only build (a callable takes it, and nothing hands it back to
 * them) has no reader: `CreatePetOptions.pet: Pet` → `PetRecord` keeps the
 * downgrade, since the wider `name` takes every value callers pass, which is
 * what `retypeTakesSuppliedValues` asks of that field. A field of a type
 * both taken and returned is asked both questions.
 *
 * Only the fork rule asks it. A recorded rename is untouched: the pass that
 * infers one through a renamed parent reads a kept field of another type as
 * its very evidence. So is a declared subtype, which says by its declaration
 * what a reader gets.
 */
function forkKeepsWhatWasRead(change: ClassifiedChange, oldT: string, newT: string, read: ReadValues): boolean {
  if (change.category === 'field_type_changed' && read.isNeverRead(change.symbol)) return true;
  const pair = JSON.stringify([oldT, newT]);
  let verdict = read.verdicts.get(pair);
  if (verdict === undefined) {
    verdict = keepsWhatWasRead(oldT, newT, read.types);
    read.verdicts.set(pair, verdict);
  }
  return verdict;
}

/** A member that carries one type text and nothing else: what the classifier
 *  is handed to compare two texts as it compares a field's. */
function memberOfType(typeText: string): CompatSymbol {
  return {
    id: '',
    kind: 'field',
    fqName: '',
    displayName: '',
    visibility: 'public',
    stability: 'stable',
    sourceKind: 'generated_model_constructor',
    typeRef: { name: typeText },
  };
}

/**
 * A snapshot's symbols, without the members of each type alias the other
 * snapshot records by name only.
 *
 * A type alias of an object type carries its members as `field` symbols
 * (`isObjectAlias`); a snapshot written before it did, and an alias that is
 * not an object type, is the alias symbol alone (`isRecordedByNameOnly`),
 * which says nothing about the members. Set against each other, every member
 * would read as added or removed, though nothing may have changed but the
 * snapshot's writer. So the members of an alias are compared only when both
 * sides record them, as `isStatic` is: here they are left out of the diff,
 * and the alias is compared by name, as it was before it carried any.
 *
 * Only an alias's members are held back. An interface's or a class's fields
 * set against a bare alias of the same name (`type Old = New` replacing a
 * struct) are compared as they always were.
 */
function comparableSymbols(snapshot: CompatSnapshot, types: DeclaredTypes, otherTypes: DeclaredTypes): CompatSymbol[] {
  const heldBack = new Set<string>();
  for (const [name, type] of types) {
    if (isObjectAlias(type) && isRecordedByNameOnly(otherTypes.get(name))) heldBack.add(name);
  }
  if (heldBack.size === 0) return snapshot.symbols;
  return snapshot.symbols.filter(
    (sym) => !(sym.kind === 'field' && typeof sym.ownerFqName === 'string' && heldBack.has(sym.ownerFqName)),
  );
}

/**
 * Detect "schema fork" antipattern and attach a remediation hint.
 *
 * Fires when:
 *  1. A return type or field type changed from `OldType` → `NewType`.
 *  2. `NewType` is newly added in the candidate snapshot.
 *  3. `NewType.fields ⊇ OldType.fields` (every field on the old type still
 *     exists on the new one — the new schema is a strict superset, so the
 *     same fields could have been added to the existing schema additively).
 *  4. The retype changes nothing about when the value may be absent
 *     (`retypeKeepsAbsence`): `ErrorBody` → `ErrorBodyWithCode | undefined`
 *     would break its readers with the fields added to `ErrorBody` as well,
 *     so the hint has nothing to offer there.
 *  5. On a field callers supply, `NewType` takes what they supply for
 *     `OldType` (`retypeTakesSuppliedValues`): a `NewType` with a required
 *     field `OldType` lacks breaks them, and the hint would tell the spec
 *     author to add that required field to `OldType` instead, which breaks
 *     them the same.
 *  6. On a value something reads, each field `NewType` keeps hands back a
 *     type the old field's type takes (`forkKeepsWhatWasRead`). With `name:
 *     string` kept as `name: string | number`, the new schema is not the
 *     old one with fields added, and widening `OldType.name` instead would
 *     break the same readers.
 *
 * Mutates `changes` in place: sets `remediation` on the matching change.
 * Leaves the original category and severity alone — this is just a hint.
 *
 * Identity match is by `displayName` of the type symbol, which corresponds
 * to the type name as it appears in `change.old.returnType` / `.type` and
 * `change.new.returnType` / `.type`.
 */
function detectForkedSchemas(
  changes: ClassifiedChange[],
  baseline: CompatSnapshot,
  candidate: CompatSnapshot,
  newlyLeftOut: ReadonlySet<string>,
  supplied: SuppliedFields,
  read: ReadValues,
): void {
  // Build name → field-name set maps from each snapshot. A "type" here is any
  // symbol that owns field/property children (alias, service_accessor, enum).
  const baselineTypeFields = collectTypeFieldSets(baseline);
  const candidateTypeFields = collectTypeFieldSets(candidate);
  const baselineTypeNames = new Set(baselineTypeFields.keys());

  for (const change of changes) {
    if (change.remediation) continue;

    let oldType: string | undefined;
    let newType: string | undefined;
    if (change.category === 'return_type_changed') {
      oldType = change.old.returnType;
      newType = change.new.returnType;
    } else if (change.category === 'field_type_changed') {
      oldType = change.old.type;
      newType = change.new.type;
    } else {
      continue;
    }
    if (!oldType || !newType || oldType === newType) continue;

    // Compare the declared types the two texts name (`bareTypeName`): this
    // covers `FooList` vs `BarList`, `Foo[]` vs `Bar[]`, and the optional
    // spellings around either (`Foo | undefined`, `?Foo`, `Optional[Foo]`).
    const oldTypeBare = bareTypeName(oldType);
    const newTypeBare = bareTypeName(newType);

    // The spellings are read through for the name, and have to say the same
    // on both sides for the retype to be a fork and nothing else.
    if (!retypeKeepsAbsence(change, newlyLeftOut)) continue;

    // The new type must be newly introduced.
    if (baselineTypeNames.has(newTypeBare)) continue;

    const oldFields = baselineTypeFields.get(oldTypeBare);
    const newFields = candidateTypeFields.get(newTypeBare);
    if (!oldFields || !newFields) continue;
    if (oldFields.size === 0) continue;

    // newFields must be a (non-strict) superset of oldFields.
    let isSuperset = true;
    for (const f of oldFields) {
      if (!newFields.has(f)) {
        isSuperset = false;
        break;
      }
    }
    if (!isSuperset) continue;

    // On a field callers supply, the new type also has to take what they
    // supply for the old one.
    if (!retypeTakesSuppliedValues(change, supplied)) continue;

    // On a value something reads, the fields the new type keeps also have
    // to hand back what the old ones did.
    if (!forkKeepsWhatWasRead(change, oldTypeBare, newTypeBare, read)) continue;

    change.remediation =
      `Schema ${codeSpan(newTypeBare)} looks like ${codeSpan(oldTypeBare)} with additional fields. ` +
      `Consider adding the new fields to ${codeSpan(oldTypeBare)} instead of forking a new schema — ` +
      `forking forces a breaking type-name change in typed SDKs, while extending the existing ` +
      `schema is additive.`;
  }
}

/**
 * Build a map from type fqName → set of (lowercased) child field names.
 * Used by `detectForkedSchemas` for superset comparison.
 */
function collectTypeFieldSets(snapshot: CompatSnapshot): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const sym of snapshot.symbols) {
    if (sym.kind !== 'field' && sym.kind !== 'property') continue;
    if (!sym.ownerFqName) continue;
    const localName = sym.fqName.includes('.') ? sym.fqName.slice(sym.fqName.lastIndexOf('.') + 1) : sym.fqName;
    let set = result.get(sym.ownerFqName);
    if (!set) {
      set = new Set<string>();
      result.set(sym.ownerFqName, set);
    }
    set.add(localName.toLowerCase());
  }
  return result;
}

/**
 * Detect type renames: a baseline type symbol disappears and a candidate
 * type symbol with the same (or superset) field set takes its place.
 *
 * Common when an upstream spec promotes a single schema into multiple
 * (e.g. `ApiKey` → `OrganizationApiKey` + `UserApiKey`). The wire shape
 * returned by individual endpoints is unchanged — `OrganizationApiKey`
 * has the same fields `ApiKey` had — so consumer code accessing those
 * fields *through a return value* keeps working. The parent symbol
 * itself, however, is gone: callers who referenced it by name (Sorbet
 * annotations, `is_a?` checks, pattern matches, deserialization targets)
 * will fail at runtime. The parent removal therefore stays `breaking`;
 * we only attach a remediation hint pointing at the new name.
 *
 * Identity criteria (must all hold):
 *   1. The removed symbol owns ≥ 1 field/property in the baseline (i.e.
 *      it's a type-shaped symbol — model/interface/class — not a plain
 *      function or constant).
 *   2. Some candidate type that did *not* exist in the baseline has a
 *      field set that is a non-strict superset of the removed type's
 *      fields. (Strict-subset would mean fields were lost — a real break.)
 *   3. The candidate type is the alphabetically-first such match, so
 *      pairing is deterministic when multiple candidates fit (e.g. both
 *      `OrganizationApiKey` and `UserApiKey` share the original fields).
 *
 * Returns a `removedName -> newName` map so a downstream cascade pass
 * can downgrade owned-field removals and `*_type_changed` pointing at
 * the same pair — those *are* downgraded to `soft-risk`, since values
 * flowing through the new type continue to expose the same fields.
 *
 * Mutates matching `symbol_removed` entries in `changes`: attaches a
 * `remediation` describing the rename. Severity is left at `breaking`.
 */
function detectTypeRenames(
  changes: ClassifiedChange[],
  baseline: CompatSnapshot,
  candidate: CompatSnapshot,
): Map<string, string> {
  const renameMap = new Map<string, string>();
  const baselineTypeFields = collectTypeFieldSets(baseline);
  const candidateTypeFields = collectTypeFieldSets(candidate);
  const baselineTypeNames = new Set(baselineTypeFields.keys());
  const candidateTypesSorted = [...candidateTypeFields.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  // Index parent `symbol_removed` changes by fqName so we can downgrade
  // them when a rename is detected. Some languages (Go's enum-alias path
  // for ordering enums; emitters that emit `type Old = New`) preserve the
  // old fqName as a candidate alias and never report a removal — that's
  // fine, the rename map is still populated for the cascade pass.
  const parentRemovalByName = new Map<string, ClassifiedChange>();
  for (const change of changes) {
    if (change.category === 'symbol_removed' && change.severity === 'breaking') {
      parentRemovalByName.set(change.old.symbol ?? '', change);
    }
  }

  // Walk every baseline type *directly*, not via `symbol_removed` events.
  // The parent-removal path alone misses rename-as-alias cases (e.g. Go
  // emits `type ApiKey = OrganizationApiKey` to preserve the old name)
  // because no `symbol_removed` fires for the old name. The structural
  // match (field-set superset) is what matters, regardless of whether
  // the old fqName persists as an alias.
  for (const [baselineTypeName, baselineFields] of baselineTypeFields) {
    if (baselineFields.size === 0) continue;

    // No-op: same name, same fields still in candidate.
    const sameNameFields = candidateTypeFields.get(baselineTypeName);
    if (sameNameFields && setEquals(baselineFields, sameNameFields)) continue;

    // Find a newly-added candidate type (not in baseline) whose field set
    // is a non-strict superset of the baseline type's fields.
    const match = candidateTypesSorted.find(([candName, candFields]) => {
      if (baselineTypeNames.has(candName)) return false;
      for (const f of baselineFields) {
        if (!candFields.has(f)) return false;
      }
      return true;
    });
    if (!match) continue;
    const [newName] = match;

    renameMap.set(baselineTypeName, newName);

    // Attach a remediation hint to the parent removal so reviewers can see
    // where the symbol moved. Severity stays `breaking`: the symbol's name
    // is gone, and callers who referenced it directly (Sorbet annotations,
    // `is_a?` checks, pattern matches, deserialization targets) will fail
    // at runtime. Languages that emit a `type Old = New` alias keep the
    // parent symbol alive, so this branch may not fire — but the rename is
    // still recorded for the cascade pass to use on field/return-type swaps.
    const parentRemoval = parentRemovalByName.get(baselineTypeName);
    if (parentRemoval) {
      parentRemoval.remediation =
        `Type ${codeSpan(baselineTypeName)} appears to have been renamed to ${codeSpan(newName)} — ` +
        `the new type has every field of the old (a non-strict superset). ` +
        `Field accesses and method calls on values of type ${codeSpan(newName)} continue to work; ` +
        `only explicit ${codeSpan(baselineTypeName)} type annotations need to migrate. ` +
        `Consider emitting a deprecated alias ${codeSpan(`type ${baselineTypeName} = ${newName}`)} in languages that support it.`;
    }
  }

  return renameMap;
}

/**
 * Transitive rename inference. After `detectTypeRenames` records direct
 * structural matches (e.g. `ApiKeyWithValue → OrganizationApiKeyWithValue`),
 * walk the parent's fields and follow the `typeRef.name` of each: if the
 * baseline parent's field references an alias-type `OldOwner` and the new
 * parent's same-named field references a different alias `NewOwner`, the
 * pair is the same type-concept under a renamed name. Record the
 * secondary rename so the cascade can downgrade any `field_type_changed`
 * pointing at the pair, and attach a remediation hint to `OldOwner`'s
 * `symbol_removed` (which stays `breaking` — see `detectTypeRenames`).
 *
 * Why this is necessary: discriminated-union owner types (Go's
 * `APIKeyWithValueOwner`, PHP/Python's nested constructor params) are
 * frequently emitted as `kind: 'alias'` symbols with no extractable
 * field children — so `collectTypeFieldSets` returns empty for them and
 * the structural matcher can't pair them directly. The transitive
 * lookup gives us a deterministic, conservative way to propagate the
 * rename: it only fires when the parent rename has already been
 * positively identified, and only follows fields that share the same
 * wire name across baseline and candidate.
 */
function inferTransitiveTypeRenames(
  typeRenames: Map<string, string>,
  baseline: CompatSnapshot,
  candidate: CompatSnapshot,
  changes: ClassifiedChange[],
): void {
  if (typeRenames.size === 0) return;

  // Index field/property symbols by `${ownerFqName}.${localName}` so we
  // can read the typeRef both sides of the rename.
  const baselineFieldType = indexFieldTypes(baseline);
  const candidateFieldType = indexFieldTypes(candidate);

  // Index parent `symbol_removed` changes for downgrade.
  const parentRemovalByName = new Map<string, ClassifiedChange>();
  for (const change of changes) {
    if (change.category === 'symbol_removed' && change.severity === 'breaking') {
      parentRemovalByName.set(change.old.symbol ?? '', change);
    }
  }

  // Walk a snapshot of the rename map — we may mutate it inside the loop
  // but only via `set`, never `delete`, and we don't re-iterate on the
  // additions in the same pass (one transitive hop is enough; deeper
  // chains can be handled by re-running, which we don't need today).
  const initialEntries = [...typeRenames.entries()];
  for (const [oldOwner, newOwner] of initialEntries) {
    // Find every baseline field on the renamed owner whose typeRef points
    // at a *different* type than the same-named field on the new owner.
    for (const [baselineKey, baselineField] of baselineFieldType) {
      if (!baselineKey.startsWith(`${oldOwner}.`)) continue;
      // The key of the lookup: it has the local name in lower case.
      const localKey = baselineKey.slice(oldOwner.length + 1);
      const candidateKey = `${newOwner}.${localKey}`;
      const candidateFieldTypeRef = candidateFieldType.get(candidateKey)?.type;
      if (!candidateFieldTypeRef) continue;

      const oldT = bareTypeName(baselineField.type);
      const newT = bareTypeName(candidateFieldTypeRef);
      if (!oldT || !newT || oldT === newT) continue;
      if (typeRenames.has(oldT)) continue; // already recorded

      typeRenames.set(oldT, newT);
      const removal = parentRemovalByName.get(oldT);
      if (removal) {
        // Severity stays `breaking` — see `detectTypeRenames` for the
        // rationale. We only attach a remediation hint here.
        // The hint names the field as the baseline SDK writes it. The key
        // of the lookup has the name in lower case, and the SDK has no
        // field with that name (`ownerref` for `ownerRef`).
        const fieldName = baselineField.written.slice(oldOwner.length + 1);
        removal.remediation =
          `Type ${codeSpan(oldT)} appears to have been renamed to ${codeSpan(newT)} — ` +
          `inferred transitively because the renamed parent ${codeSpan(oldOwner)} → ${codeSpan(newOwner)} ` +
          `has a ${codeSpan(fieldName)} field whose type swapped from ${codeSpan(oldT)} to ${codeSpan(newT)}. ` +
          `Consider emitting a deprecated alias ${codeSpan(`type ${oldT} = ${newT}`)} in languages that support it.`;
      }
    }
  }
}

/** A field or a property of a snapshot, as `inferTransitiveTypeRenames` reads it. */
interface IndexedFieldType {
  /** The name of the type of the field: `typeRef.name`. */
  type: string;
  /** `${ownerFqName}.${localName}`, with the local name as the SDK writes it. */
  written: string;
}

/**
 * Index the field and property symbols of a snapshot by
 * `${ownerFqName}.${localName}`.
 *
 * The key has the local name in lower case, so one field pairs across two
 * spellings of its name (`ownerRef` in the baseline, `OwnerRef` in the
 * candidate). The key is for the lookup only. A text for a person takes the
 * name from `written`, which keeps the name as the SDK writes it. Two
 * fields of one owner that differ in case only have one key: the later
 * field gives the type and the written name.
 */
function indexFieldTypes(snapshot: CompatSnapshot): Map<string, IndexedFieldType> {
  const index = new Map<string, IndexedFieldType>();
  for (const sym of snapshot.symbols) {
    if (sym.kind !== 'field' && sym.kind !== 'property') continue;
    if (!sym.ownerFqName || !sym.typeRef) continue;
    const localName = sym.fqName.includes('.') ? sym.fqName.slice(sym.fqName.lastIndexOf('.') + 1) : sym.fqName;
    index.set(`${sym.ownerFqName}.${localName.toLowerCase()}`, {
      type: sym.typeRef.name,
      written: `${sym.ownerFqName}.${localName}`,
    });
  }
  return index;
}

/**
 * Detect enum canonical-flips: a baseline enum disappears and a candidate
 * enum with the **same wire-value set** takes its place.
 *
 * Caused by the emitter's enum-dedup heuristic picking a different
 * canonical name when a new same-shape enum joins the spec. Languages
 * that emit type aliases (Go, Ruby, Python, PHP, Kotlin) handle this
 * transparently via `type Old = New`; languages without first-class
 * aliases (dotnet) report the old enum as removed. The wire values are
 * unchanged — every legal value still serializes to the same JSON — so
 * consumer code constructing or matching on these enum values keeps
 * working. Only references to the typed enum class need migration.
 *
 * Identity criterion: a removed enum's value set is *exactly* equal to
 * a newly-added enum's value set (not superset — narrowing the value
 * set would be a real break for consumers expecting the dropped values).
 */
function detectEnumRenames(
  changes: ClassifiedChange[],
  baseline: CompatSnapshot,
  candidate: CompatSnapshot,
): Map<string, string> {
  const renameMap = new Map<string, string>();
  const baselineEnumValues = collectEnumValueSets(baseline);
  const candidateEnumValues = collectEnumValueSets(candidate);
  const baselineEnumNames = new Set(baselineEnumValues.keys());

  const candidateEnumsSorted = [...candidateEnumValues.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  // Index `symbol_removed` changes by fqName for O(1) lookup when downgrading
  // a parent removal (only some languages report one; others alias).
  const parentRemovalByName = new Map<string, ClassifiedChange>();
  for (const change of changes) {
    if (change.category === 'symbol_removed' && change.severity === 'breaking') {
      parentRemovalByName.set(change.old.symbol ?? '', change);
    }
  }

  // Walk every baseline enum *directly*, not via `symbol_removed` events.
  // The parent-removal path alone misses canonical-flips in languages that
  // alias non-canonical enums (Go, Ruby, Python, PHP, Kotlin): the old
  // fqName persists as `type ApplicationsOrder = APIKeysOrder`, no parent
  // `symbol_removed` fires, and the rename map stays empty — so the
  // member-removal cascade never runs. Iterating baseline enums fixes this
  // by deciding "did this enum's value set move to a different owner?"
  // independent of whether the parent symbol survived.
  for (const [baselineEnumName, baselineValues] of baselineEnumValues) {
    if (baselineValues.size === 0) continue;

    // No-op case: same name, same value set still present in candidate.
    const sameNameValues = candidateEnumValues.get(baselineEnumName);
    if (sameNameValues && setEquals(baselineValues, sameNameValues)) continue;

    // Find a newly-added candidate enum (not present under that name in
    // the baseline) with an exactly-equal wire-value set.
    const match = candidateEnumsSorted.find(
      ([candName, candValues]) => !baselineEnumNames.has(candName) && setEquals(baselineValues, candValues),
    );
    if (!match) continue;
    const [newName] = match;

    renameMap.set(baselineEnumName, newName);

    // Attach a remediation hint to the parent removal if one was reported
    // (dotnet path). Severity stays `breaking`: even though the wire values
    // are unchanged, the typed enum class is gone, so callers referencing
    // it by name will fail to compile or resolve. See `detectTypeRenames`
    // for the full rationale.
    const parentRemoval = parentRemovalByName.get(baselineEnumName);
    if (parentRemoval) {
      parentRemoval.remediation =
        `Enum ${codeSpan(baselineEnumName)} appears to have been renamed to ${codeSpan(newName)} — ` +
        `both enums have identical wire values, so on-the-wire serialization is unchanged. ` +
        `This is typically the emitter's dedup canonical-flip after a new same-shape enum joined the spec. ` +
        `Consider emitting a deprecated alias in languages that support it, or pinning the canonical via emitter config.`;
    }
  }

  return renameMap;
}

/**
 * Cascade rename downgrades to changes whose meaning depends on a renamed
 * symbol. Walks every change and:
 *
 *   - Downgrades child removals (`Owner.field` removed where `Owner` was
 *     renamed) — the field still exists, just under a new owner fqName.
 *     Same logic for enum members under a renamed enum.
 *   - Downgrades `return_type_changed` / `field_type_changed` whose
 *     old → new pair matches a recorded rename — the type swap is the
 *     rename itself, not a meaningful signature break.
 *
 *   - Downgrades a `return_type_changed` / `field_type_changed` to a type
 *     the candidate declares as a subtype of the old one (`declaresSupertype`)
 *     — every value of the new type is a value of the old, which is what
 *     code that reads the value needs. A field callers supply is written
 *     too, and is credited when the subtype also takes what they supply
 *     (`retypeTakesSuppliedValues`), as a fork or a rename of it is.
 *
 * A `*_type_changed` is downgraded for being a change of the type's name and
 * nothing more, so none of the three is, by any of these rules, when it also
 * changes when the value may be absent (`retypeKeepsAbsence`), or when it is
 * the retype of a field callers supply to a type that no longer takes what
 * they supply (`retypeTakesSuppliedValues`). A schema fork is not, either,
 * when a field the new type keeps no longer hands a reader what the old one
 * did (`forkKeepsWhatWasRead`).
 *
 * Each cascaded change gets a remediation pointing at the parent rename
 * so the reviewer can find the explanation in the report.
 */
function cascadeRenameDowngrades(
  changes: ClassifiedChange[],
  typeRenames: Map<string, string>,
  enumRenames: Map<string, string>,
  baseline: CompatSnapshot,
  candidate: CompatSnapshot,
  candidateTypes: DeclaredTypes,
  supplied: SuppliedFields,
  newlyLeftOut: ReadonlySet<string>,
  read: ReadValues,
): void {
  // Lazy-built field-set maps for the structural-equivalence fallback used
  // by `*_type_changed`. Both maps are needed even when no renames were
  // recorded — the structural test handles cases where both old and new
  // types coexist (e.g. a method's return type was redirected from an
  // existing schema to a structurally-equivalent newly-added schema, the
  // canonical fork antipattern).
  let baselineTypeFields: Map<string, Set<string>> | undefined;
  let candidateTypeFields: Map<string, Set<string>> | undefined;
  const getBaselineFields = (): Map<string, Set<string>> => {
    if (!baselineTypeFields) baselineTypeFields = collectTypeFieldSets(baseline);
    return baselineTypeFields;
  };
  const getCandidateFields = (): Map<string, Set<string>> => {
    if (!candidateTypeFields) candidateTypeFields = collectTypeFieldSets(candidate);
    return candidateTypeFields;
  };

  /**
   * Structural equivalence: candidate type's field set is a non-strict
   * superset of baseline type's field set, AND the candidate type was
   * newly added in this diff (not a swap to a pre-existing type, which
   * is a real signature break the consumer chose), AND, on a value
   * something reads, each field the candidate type keeps hands back a type
   * the baseline field's type takes (`forkKeepsWhatWasRead`). When
   * `New ⊇ Old`, `New` is new and its kept fields read as they did, every
   * field the consumer accessed on the old type still exists on the value
   * they receive, with a type their code already handles — so the swap is
   * non-breaking at the value level even though the declared type changed.
   * This is the fork-detector's positive signal, applied as a severity
   * downgrade in addition to the existing remediation hint.
   *
   * `Pet { id: string; name: string }` → a new `PetRecord { id: string;
   * name: string; tag?: string }` is equivalent. A new `PetRecord { id:
   * string; name: string | number }` is not, on a return or on a field of a
   * type callers are handed: it keeps every name, and
   * `const name: string = pet.name` no longer compiles.
   */
  const isStructurallyEquivalent = (change: ClassifiedChange, oldT: string, newT: string): boolean => {
    if (!oldT || !newT || oldT === newT) return false;
    const baselineFields = getBaselineFields();
    const candidateFields = getCandidateFields();
    // The new type must be newly introduced — a swap to an existing type
    // is a real signature change the consumer chose, not a rename.
    if (baselineFields.has(newT)) return false;
    const oldFields = baselineFields.get(oldT);
    const newFields = candidateFields.get(newT);
    if (!oldFields || !newFields) return false;
    if (oldFields.size === 0) return false;
    for (const f of oldFields) {
      if (!newFields.has(f)) return false;
    }
    return forkKeepsWhatWasRead(change, oldT, newT, read);
  };

  /**
   * A retype that narrows to a declared subtype and does nothing else: the
   * candidate declares that `newT` extends `oldT` (`declaresSupertype`), and
   * the two type texts are one text with the type's name swapped. `ErrorBody`
   * → `DetailedErrorBody` is, and so is `ErrorBody[] | undefined` →
   * `DetailedErrorBody[] | undefined`. A retype that also changes what stands
   * around the name is not: `ErrorBody` → `DetailedErrorBody[]` hands the
   * caller a list, `ErrorBody` → `DetailedErrorBody | undefined` a value that
   * may be missing.
   *
   * Nor is one under a generic that may take its argument. `Sink<ErrorBody>`
   * → `Sink<DetailedErrorBody>` narrows what `Sink<T>.accept(value: T)`
   * takes, and neither a type text nor the snapshot says how a generic uses
   * its argument. So the name is read through a generic only when it is one
   * known to hand its argument back, a promise or a collection
   * (`handsBackItsArgument`), and the SDK declares no type of that name: a
   * `Sequence<T>` of its own is as unknown as its `Sink<T>`. The same goes
   * for a wrapper the name is read through as "or no value": `Option<T>` is
   * Rust's until the SDK declares an `Option<T>` that takes a `T`.
   */
  const narrowsToDeclaredSubtype = (
    oldText: string | undefined,
    newText: string | undefined,
    oldT: string,
    newT: string,
  ): boolean => {
    if (oldText === undefined || newText === undefined || oldT === '' || newT === '') return false;
    if (oldText.split(oldT).join('\0') !== newText.split(newT).join('\0')) return false;
    const generic = genericWrapperOf(newText);
    if (generic !== undefined && !handsBackItsArgument(generic)) return false;
    const ofTheSdk = (wrapper: string): boolean => typeNamesIn(wrapper).some((name) => candidateTypes.has(name));
    if (namesWithArguments(newText).some(ofTheSdk)) return false;
    return declaresSupertype(candidateTypes, newT, oldT);
  };

  for (const change of changes) {
    if (change.severity !== 'breaking') continue;

    if (change.category === 'symbol_removed') {
      const removed = change.old.symbol ?? '';
      const dotIdx = removed.indexOf('.');
      if (dotIdx <= 0) continue;
      const ownerName = removed.slice(0, dotIdx);
      const renamedTo = typeRenames.get(ownerName) ?? enumRenames.get(ownerName);
      if (!renamedTo) continue;
      change.severity = 'soft-risk';
      change.remediation =
        `Owned by renamed symbol ${codeSpan(ownerName)} (now ${codeSpan(renamedTo)}). ` +
        `The same member exists on the new symbol under ${codeSpan(`${renamedTo}.${removed.slice(dotIdx + 1)}`)}.`;
      continue;
    }

    if (change.category === 'return_type_changed') {
      const oldT = bareTypeName(change.old.returnType ?? '');
      const newT = bareTypeName(change.new.returnType ?? '');
      // A return that may now be missing, or may no longer be: more than the
      // swap of names every rule below credits.
      if (!retypeKeepsAbsence(change, newlyLeftOut)) continue;
      if (typeRenames.get(oldT) === newT) {
        change.severity = 'soft-risk';
        change.remediation =
          `Return type swap matches recorded rename ${codeSpan(oldT)} → ${codeSpan(newT)}. ` +
          `The underlying field set is preserved (see the rename advisory on ${codeSpan(oldT)}).`;
      } else if (isStructurallyEquivalent(change, oldT, newT)) {
        // Downgrade severity for the structural-equivalence case (the
        // fork-detector's positive signal). Preserve any remediation
        // already attached by `detectForkedSchemas` — its message
        // already explains the situation; we only need to flip severity.
        change.severity = 'soft-risk';
        if (!change.remediation) {
          change.remediation =
            `Return type swap from ${codeSpan(oldT)} to ${codeSpan(newT)} is structurally equivalent — ` +
            `every field on ${codeSpan(oldT)} still exists on ${codeSpan(newT)}. ` +
            `Consumer code accessing fields on the returned value continues to work; ` +
            `only explicit ${codeSpan(oldT)} type annotations need to migrate.`;
        }
      } else if (narrowsToDeclaredSubtype(change.old.returnType, change.new.returnType, oldT, newT)) {
        // The new type says it is a kind of the old one, whether or not it
        // is new: what a caller did with the result still type-checks.
        change.severity = 'soft-risk';
        change.remediation ??= declaredSubtypeRemediation('Return type', oldT, newT);
      }
      continue;
    }

    if (change.category === 'field_type_changed') {
      const oldT = bareTypeName(change.old.type ?? '');
      const newT = bareTypeName(change.new.type ?? '');
      if (!retypeKeepsAbsence(change, newlyLeftOut)) continue;
      // A field callers supply, whose new type no longer takes what they
      // supply: more than the swap of names every rule below credits.
      if (!retypeTakesSuppliedValues(change, supplied)) continue;
      const renamedTo = typeRenames.get(oldT) ?? enumRenames.get(oldT);
      if (renamedTo === newT) {
        change.severity = 'soft-risk';
        change.remediation =
          `Field type swap matches recorded rename ${codeSpan(oldT)} → ${codeSpan(newT)}. ` +
          `On-the-wire shape is unchanged (see the rename advisory on ${codeSpan(oldT)}).`;
      } else if (isStructurallyEquivalent(change, oldT, newT)) {
        change.severity = 'soft-risk';
        if (!change.remediation) {
          change.remediation =
            `Field type swap from ${codeSpan(oldT)} to ${codeSpan(newT)} is structurally equivalent — ` +
            `every field on ${codeSpan(oldT)} still exists on ${codeSpan(newT)}.`;
        }
      } else if (narrowsToDeclaredSubtype(change.old.type, change.new.type, oldT, newT)) {
        // A subtype's value is still one of the old type for a reader, and on
        // a field callers supply `retypeTakesSuppliedValues` has already asked
        // whether the subtype takes what they pass.
        change.severity = 'soft-risk';
        change.remediation ??= declaredSubtypeRemediation('Field type', oldT, newT);
      }
    }
  }
}

function declaredSubtypeRemediation(position: 'Return type' | 'Field type', oldT: string, newT: string): string {
  return (
    `${position} swap from ${codeSpan(oldT)} to ${codeSpan(newT)} narrows to a declared subtype — ` +
    `${codeSpan(newT)} extends ${codeSpan(oldT)}, so every value of the new type is still a value of the old one. ` +
    `Code that reads the value continues to work; only code that produces one ` +
    `(a test double, an override) has to supply ${codeSpan(newT)}.`
  );
}

/**
 * Downgrade a `parameter_type_narrowed` whose new type accepts every value
 * of the old one (`acceptsEveryValue`) to soft-risk, with a hint that says
 * which rule found it.
 *
 * The classifier reports any parameter whose type text changed, and cannot
 * tell which way: `petId: string` → `string | number` takes more than it
 * did, `string | number` → `string` takes less. Only the second stops a call
 * site from compiling. The first stays in the report, as a `return_type_changed`
 * to an equivalent type does: code that names the old type explicitly keeps
 * compiling but may want the new one.
 *
 * The two type texts are read with the names each parameter lists as the
 * SDK's own (`localNames`): `T` is the callable's type parameter on one
 * method and another's on the next, and neither is in a snapshot's
 * declarations.
 *
 * Mutates `changes` in place. A retype the snapshots cannot settle keeps its
 * severity.
 */
function creditAcceptedParameterTypes(
  changes: ClassifiedChange[],
  context: ParameterTypeContext,
  localNames: ReadonlyMap<ClassifiedChange, LocalNamesOfBoth>,
): void {
  for (const change of changes) {
    if (change.category !== 'parameter_type_narrowed' || change.severity !== 'breaking') continue;
    const accepted = acceptsEveryValue(change.old.type, change.new.type, {
      ...context,
      localNames: localNames.get(change),
    });
    if (accepted === undefined) continue;
    change.severity = 'soft-risk';
    change.remediation ??= acceptedParameterTypeRemediation(change.old.type, change.new.type, accepted);
  }
}

/** `localNames` of the parameter one side of a `parameter_type_narrowed`
 *  describes, by its name and its type text, as the key stands in the
 *  snapshot; undefined when the callable has no such parameter or the
 *  parameter no such key. Of two parameters under one name (a snapshot put
 *  together by hand) the last is the one the classifier compares. */
function parameterLocalNames(callable: CompatSymbol | undefined, described: Record<string, string>): unknown {
  const parameters: unknown = callable?.parameters;
  if (!Array.isArray(parameters)) return undefined;
  for (let index = parameters.length - 1; index >= 0; index--) {
    const parameter = parameters[index];
    if (parameter?.publicName === described.parameter && parameter?.type?.name === described.type) {
      return parameter.localNames;
    }
  }
  return undefined;
}

function acceptedParameterTypeRemediation(oldText: string, newText: string, accepted: ParameterTypeAcceptance): string {
  if (accepted.rule === 'declared-supertype') {
    const { oldType, newType } = accepted;
    return (
      `Parameter type swap from ${codeSpan(oldType)} to ${codeSpan(newType)} widens to a declared supertype — ` +
      `${codeSpan(oldType)} extends ${codeSpan(newType)}, so every value callers pass today is still accepted. ` +
      `Call sites continue to work; only code that overrides or implements the method has to take ${codeSpan(newType)}.`
    );
  }
  const swap = `Parameter type swap from ${codeSpan(oldText)} to ${codeSpan(newText)} accepts every argument callers pass today — `;
  if (accepted.fields.length === 0) {
    return (
      `${swap}every member of the old type is still a member of the new one. ` +
      `Call sites continue to compile; only code that repeats the parameter's type (a wrapper, an override) may want the new one.`
    );
  }
  const kept = accepted.fields
    .map(
      ({ oldType, newType }) =>
        `${codeSpan(newType)} keeps every field of ${codeSpan(oldType)} and requires none that ${codeSpan(oldType)} did not`,
    )
    .join('; ');
  const names = accepted.fields.map(({ oldType }) => codeSpan(oldType)).join(', ');
  return (
    `${swap}${kept}. ` +
    `Call sites continue to compile; only code that names ${names} explicitly may want the new type.`
  );
}

/**
 * Build a map from enum fqName → set of wire values. Used by
 * `detectEnumRenames` to find structurally-identical enums across
 * baseline and candidate. Wire values come from `enum_member.value`
 * (the JSON-level value) — not the member names, which are
 * language-specific PascalCase forms.
 *
 * Members whose `value` is undefined are skipped — they contribute no
 * identity information.
 */
function collectEnumValueSets(snapshot: CompatSnapshot): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const sym of snapshot.symbols) {
    if (sym.kind !== 'enum_member') continue;
    if (!sym.ownerFqName) continue;
    if (sym.value === undefined) continue;
    let set = result.get(sym.ownerFqName);
    if (!set) {
      set = new Set<string>();
      result.set(sym.ownerFqName, set);
    }
    set.add(String(sym.value));
  }
  return result;
}

/** Set equality for the small string sets used by rename detection. */
function setEquals(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

/**
 * The row of a field that states the same fact as a row of the constructor
 * of its model, by the category of the constructor's row.
 *
 * - A retype, when the parameter has the type of the field
 *   (`statesTheFactOfTheField`). The field's `field_type_changed` reports it
 *   for the code that reads the member and for the code that supplies it,
 *   and the rules that weigh a retype (a schema fork, a rename, a declared
 *   subtype) read that row.
 * - A parameter that callers must now pass. The field's
 *   `field_requiredness_increased` reports it for a model that a callable
 *   takes.
 *
 * No other category is here. A field that is added, removed or renamed is a
 * fact for the code that reads the model. The constructor's row for the
 * parameter is a fact for the code that builds the model, and it holds what
 * no row of a field can state: the position of the parameter.
 */
const SAME_FACT_OF_THE_FIELD: ReadonlyMap<string, string> = new Map([
  ['parameter_type_narrowed', 'field_type_changed'],
  ['parameter_requiredness_increased', 'field_requiredness_increased'],
]);

/** The constructor of a model that `diffSnapshots` compares. */
interface ModelConstructor {
  /** The name of the model (`ownerFqName` of the baseline's constructor). */
  model: string;
  /** The `constructor` symbol of the candidate. */
  constructor: CompatSymbol;
}

/**
 * The name of the `field` symbol that a parameter of a model's constructor
 * sets: the field of the model under the name of the parameter, or under the
 * parameter's `wireName` where the snapshot records one. The Kotlin
 * extractor keys the fields of a data class by their `@JsonProperty` names,
 * so the parameter `ownerId` sets the field `CreatePetOptions.owner_id`.
 *
 * The answer is a name only. The snapshot can have no field under it: a
 * Kotlin parameter whose type has a comma is in the constructor and not in
 * the fields.
 */
function fieldOfParameter({ model, constructor }: ModelConstructor, parameterName: string): string {
  const parameters: unknown = constructor.parameters;
  const parameter = Array.isArray(parameters)
    ? parameters.find((entry) => entry?.publicName === parameterName)
    : undefined;
  const fieldName = typeof parameter?.wireName === 'string' ? parameter.wireName : parameterName;
  return `${model}.${fieldName}`;
}

/**
 * Take out each row of a model's constructor that states a fact a row of
 * the parameter's field states already (`SAME_FACT_OF_THE_FIELD`).
 *
 * The constructor of a model takes the fields of the model, so one edit of
 * the SDK changes a field and its parameter together. Without this step a
 * retyped member is two rows. The second row is a breaking
 * `parameter_type_narrowed` beside a field row that a rule made soft-risk,
 * and the report then fails for a change that it weighed as safe.
 *
 * The constructor's row goes only when the field's row is there and states
 * the same fact (`statesTheFactOfTheField`). A parameter with no field in
 * the snapshot, a parameter whose field did not change, a parameter of
 * another type than its field, and a model that no callable takes (which
 * has no `field_requiredness_increased`) keep the constructor's row: each
 * change is reported one time, and none is lost.
 *
 * `constructorRows` holds each change of a model's constructor with the
 * model and the constructor of the candidate. `sameType` tells whether two
 * type texts are one type, as the classifier compares the two texts of a
 * field. Mutates `changes` in place.
 */
function dropRepeatedConstructorRows(
  changes: ClassifiedChange[],
  constructorRows: ReadonlyMap<ClassifiedChange, ModelConstructor>,
  sameType: (one: string, other: string) => boolean,
): void {
  if (constructorRows.size === 0) return;
  const reported = new Map<string, ClassifiedChange>();
  for (const change of changes) {
    if (!constructorRows.has(change)) reported.set(`${change.category} ${change.symbol}`, change);
  }
  for (let index = changes.length - 1; index >= 0; index--) {
    const change = changes[index];
    const constructor = constructorRows.get(change);
    const sameFact = SAME_FACT_OF_THE_FIELD.get(change.category);
    if (constructor === undefined || sameFact === undefined) continue;
    const ofTheField = reported.get(`${sameFact} ${fieldOfParameter(constructor, change.new.parameter)}`);
    if (ofTheField !== undefined && statesTheFactOfTheField(change, ofTheField, sameType)) changes.splice(index, 1);
  }
}

/**
 * Whether a row of a model's constructor states the fact that the row of
 * the parameter's field states (`SAME_FACT_OF_THE_FIELD` gives the pair).
 *
 * A parameter and its field are two declarations, and a name does not make
 * them one type. A Swift `init(owner: String)` can set a property `owner:
 * Owner`, and the two can change in one release: `owner: OwnerWithCode` and
 * `init(owner: Int)`. The field's row is then for the code that reads
 * `pet.owner`, and a rule can make it soft-risk. The call `Pet(owner: "x")`
 * no longer compiles, and only the constructor's row says so.
 *
 * So a retype of the parameter is the retype of the field only when the two
 * old types are one type and the two new types are one type (`sameType`:
 * Python writes one type in more than one text). A parameter that callers
 * must now pass is one fact with the field's row, of each type: the
 * constructor is how a caller passes the field.
 */
function statesTheFactOfTheField(
  ofTheConstructor: ClassifiedChange,
  ofTheField: ClassifiedChange,
  sameType: (one: string, other: string) => boolean,
): boolean {
  if (ofTheConstructor.category !== 'parameter_type_narrowed') return true;
  const texts = [ofTheConstructor.old.type, ofTheField.old.type, ofTheConstructor.new.type, ofTheField.new.type];
  if (!texts.every((text) => typeof text === 'string')) return false;
  return sameType(texts[0], texts[1]) && sameType(texts[2], texts[3]);
}

/**
 * Check if a symbol is a constructor belonging to a service wrapper class.
 *
 * Service wrapper constructors are internal plumbing (taking a client/config
 * object) — users interact with services via `client.admin_portal`, not
 * `new AdminPortal(...)`.  Changes to these constructors should not be
 * reported as breaking.
 *
 * Catches two patterns:
 *  - Ruby: kind === 'constructor', ownerFqName is a service_accessor
 *  - PHP:  kind === 'callable' with fqName ending in '.__construct'
 */
function isServiceWrapperConstructor(sym: CompatSymbol, serviceAccessors: Set<string>): boolean {
  if (!sym.ownerFqName || !serviceAccessors.has(sym.ownerFqName)) return false;
  if (sym.kind === 'constructor') return true;
  if (sym.kind === 'callable' && sym.fqName.endsWith('.__construct')) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Legacy: ApiSurface-based diff (delegates to existing logic)
// ---------------------------------------------------------------------------

/**
 * Compare two ApiSurface objects and return a DiffResult.
 *
 * This preserves the existing diffing behavior used by the overlay retry loop,
 * compat check, and all existing tests. The internal implementation uses the
 * same algorithms as before to maintain full backward compatibility with
 * overlay patching and verification workflows.
 */
export function diffSurfaces(baseline: ApiSurface, candidate: ApiSurface, hints: LanguageHints): DiffResult {
  const violations: Violation[] = [];
  const additions: Addition[] = [];
  let totalBaseline = 0;
  let preserved = 0;

  // Diff classes
  for (const [name, baseClass] of Object.entries(baseline.classes)) {
    totalBaseline++;
    const candClass = candidate.classes[name];
    if (!candClass) {
      violations.push({
        category: 'public-api',
        severity: 'breaking',
        symbolPath: name,
        baseline: name,
        candidate: '(missing)',
        message: `Class ${codeSpan(name)} exists in baseline but not in generated output`,
      });
      totalBaseline += Object.values(baseClass.methods).reduce((sum, overloads) => sum + overloads.length, 0);
      totalBaseline += Object.keys(baseClass.properties).length;
      continue;
    }
    preserved++;

    // Diff methods (each method name maps to an array of overloads)
    for (const [methodName, baseOverloads] of Object.entries(baseClass.methods)) {
      const candOverloads = candClass.methods[methodName];
      for (const baseMethod of baseOverloads) {
        totalBaseline++;
        if (!candOverloads || candOverloads.length === 0) {
          violations.push({
            category: 'public-api',
            severity: 'breaking',
            symbolPath: `${name}.${methodName}`,
            baseline: methodName,
            candidate: '(missing)',
            message: `Method ${codeSpan(`${name}.${methodName}`)} exists in baseline but not in generated output`,
          });
          continue;
        }
        const candMethod = candOverloads.find((c) => signaturesMatch(baseMethod, c));
        if (!candMethod) {
          // Fallback: check language-specific signature equivalence
          const equivalentMethod = hints.isSignatureEquivalent
            ? candOverloads.find((c) => hints.isSignatureEquivalent!(baseMethod, c, candidate))
            : undefined;
          if (equivalentMethod) {
            preserved++;
            continue;
          }
          violations.push({
            category: 'signature',
            severity: 'breaking',
            symbolPath: `${name}.${methodName}`,
            baseline: formatSignature(baseMethod),
            candidate: formatSignature(candOverloads[0]),
            message: `Signature mismatch for ${codeSpan(`${name}.${methodName}`)}`,
          });
          continue;
        }
        preserved++;
      }
    }

    // Check for new methods (additions)
    for (const methodName of Object.keys(candClass.methods)) {
      if (!baseClass.methods[methodName]) {
        additions.push({ symbolPath: `${name}.${methodName}`, symbolType: 'method' });
      }
    }

    // Diff properties
    for (const [propName, baseProp] of Object.entries(baseClass.properties)) {
      totalBaseline++;
      const candProp = candClass.properties[propName];
      if (!candProp) {
        violations.push({
          category: 'public-api',
          severity: 'breaking',
          symbolPath: `${name}.${propName}`,
          baseline: baseProp.type,
          candidate: '(missing)',
          message: `Property ${codeSpan(`${name}.${propName}`)} exists in baseline but not in generated output`,
        });
        continue;
      }
      if (baseProp.type !== candProp.type) {
        const nullableOnly = hints.isNullableOnlyDifference(baseProp.type, candProp.type);
        violations.push({
          category: 'signature',
          severity: nullableOnly ? 'warning' : 'breaking',
          symbolPath: `${name}.${propName}`,
          baseline: baseProp.type,
          candidate: candProp.type,
          message: `Property type mismatch for ${codeSpan(`${name}.${propName}`)}`,
        });
        if (nullableOnly) preserved++;
        continue;
      }
      preserved++;
    }

    // Check for new properties (additions)
    for (const propName of Object.keys(candClass.properties)) {
      if (!baseClass.properties[propName]) {
        additions.push({ symbolPath: `${name}.${propName}`, symbolType: 'property' });
      }
    }
  }

  // Check for new classes (additions)
  for (const name of Object.keys(candidate.classes)) {
    if (!baseline.classes[name]) {
      additions.push({ symbolPath: name, symbolType: 'class' });
    }
  }

  // Precompute lowercased field/property name sets for field-structure matching
  const candIfaceFieldSets = new Map<string, Set<string>>();
  for (const [n, iface] of Object.entries(candidate.interfaces)) {
    candIfaceFieldSets.set(n, new Set(Object.keys(iface.fields).map((f) => f.toLowerCase())));
  }
  const candClassPropSets = new Map<string, Set<string>>();
  for (const [n, cls] of Object.entries(candidate.classes)) {
    candClassPropSets.set(n, new Set(Object.keys(cls.properties).map((f) => f.toLowerCase())));
  }

  // Diff interfaces
  for (const [name, baseIface] of Object.entries(baseline.interfaces)) {
    totalBaseline++;
    const candIface = candidate.interfaces[name];
    if (!candIface) {
      let tolerated = false;
      if (hints.tolerateCategoryMismatch && name.startsWith('Serialized')) {
        const baseName = name.slice('Serialized'.length);
        if (candidate.interfaces[baseName] || candidate.classes[baseName]) {
          tolerated = true;
        }
      }
      if (tolerated) {
        preserved++;
        totalBaseline += Object.keys(baseIface.fields).length;
        preserved += Object.keys(baseIface.fields).length;
        continue;
      }
      if (!tolerated) {
        const baseFieldNamesLower = new Set(Object.keys(baseIface.fields).map((f) => f.toLowerCase()));
        if (baseFieldNamesLower.size > 0) {
          for (const [, candFieldNamesLower] of candIfaceFieldSets) {
            if (
              candFieldNamesLower.size === baseFieldNamesLower.size &&
              [...baseFieldNamesLower].every((f) => candFieldNamesLower.has(f))
            ) {
              tolerated = true;
              break;
            }
          }
          if (!tolerated) {
            for (const [, candPropNamesLower] of candClassPropSets) {
              if (
                candPropNamesLower.size === baseFieldNamesLower.size &&
                [...baseFieldNamesLower].every((f) => candPropNamesLower.has(f))
              ) {
                tolerated = true;
                break;
              }
            }
          }
        } else {
          tolerated = true;
        }
      }
      if (tolerated) {
        preserved++;
        totalBaseline += Object.keys(baseIface.fields).length;
        preserved += Object.keys(baseIface.fields).length;
        continue;
      }
      violations.push({
        category: 'public-api',
        severity: 'breaking',
        symbolPath: name,
        baseline: name,
        candidate: '(missing)',
        message: `Interface ${codeSpan(name)} exists in baseline but not in generated output`,
      });
      totalBaseline += Object.keys(baseIface.fields).length;
      continue;
    }
    preserved++;

    for (const [fieldName, baseField] of Object.entries(baseIface.fields)) {
      totalBaseline++;
      const candField = candIface.fields[fieldName];
      if (!candField) {
        const baseTypeClean = baseField.type.replace(/\[\]$/, '').replace(/ \| null$/, '');
        const typeIsUnresolvable = NAMED_TYPE_RE.test(baseTypeClean) && !typeExistsInSurface(baseTypeClean, candidate);
        violations.push({
          category: 'public-api',
          severity: typeIsUnresolvable ? 'warning' : 'breaking',
          symbolPath: `${name}.${fieldName}`,
          baseline: baseField.type,
          candidate: '(missing)',
          message: `Field ${codeSpan(`${name}.${fieldName}`)} exists in baseline but not in generated output`,
        });
        if (typeIsUnresolvable) preserved++;
        continue;
      }
      if (baseField.type !== candField.type) {
        if (hints.isUnionReorder(baseField.type, candField.type)) {
          preserved++;
          continue;
        }
        if (hints.isTypeEquivalent?.(baseField.type, candField.type, candidate)) {
          preserved++;
          continue;
        }
        const nullableOnly = hints.isNullableOnlyDifference(baseField.type, candField.type);
        const genericParam = hints.isGenericTypeParam(baseField.type);
        const extractionArtifact = hints.isExtractionArtifact(candField.type);
        const isWarning = nullableOnly || genericParam || extractionArtifact;
        violations.push({
          category: 'signature',
          severity: isWarning ? 'warning' : 'breaking',
          symbolPath: `${name}.${fieldName}`,
          baseline: baseField.type,
          candidate: candField.type,
          message: `Field type mismatch for ${codeSpan(`${name}.${fieldName}`)}`,
        });
        if (isWarning) preserved++;
        continue;
      }
      preserved++;
    }

    for (const fieldName of Object.keys(candIface.fields)) {
      if (!baseIface.fields[fieldName]) {
        additions.push({ symbolPath: `${name}.${fieldName}`, symbolType: 'property' });
      }
    }
  }

  // Check for new interfaces (additions)
  for (const name of Object.keys(candidate.interfaces)) {
    if (!baseline.interfaces[name]) {
      additions.push({ symbolPath: name, symbolType: 'interface' });
    }
  }

  // Diff type aliases
  for (const [name, baseAlias] of Object.entries(baseline.typeAliases)) {
    totalBaseline++;
    const candAlias = candidate.typeAliases[name];
    if (!candAlias) {
      if (hints.tolerateCategoryMismatch && typeExistsInSurface(name, candidate)) {
        preserved++;
        continue;
      }
      violations.push({
        category: 'public-api',
        severity: 'breaking',
        symbolPath: name,
        baseline: baseAlias.value,
        candidate: '(missing)',
        message: `Type alias ${codeSpan(name)} exists in baseline but not in generated output`,
      });
      continue;
    }
    if (baseAlias.value !== candAlias.value) {
      if (hints.isUnionReorder(baseAlias.value, candAlias.value)) {
        preserved++;
        continue;
      }
      const nullableOnly = hints.isNullableOnlyDifference(baseAlias.value, candAlias.value);
      violations.push({
        category: 'signature',
        severity: nullableOnly ? 'warning' : 'breaking',
        symbolPath: name,
        baseline: baseAlias.value,
        candidate: candAlias.value,
        message: `Type alias value mismatch for ${codeSpan(name)}`,
      });
      if (nullableOnly) preserved++;
      continue;
    }
    preserved++;
  }

  // Check for new type aliases (additions)
  for (const name of Object.keys(candidate.typeAliases)) {
    if (!baseline.typeAliases[name]) {
      additions.push({ symbolPath: name, symbolType: 'type-alias' });
    }
  }

  // Diff enums
  for (const [name, baseEnum] of Object.entries(baseline.enums)) {
    totalBaseline++;
    const candEnum = candidate.enums[name];
    if (!candEnum) {
      violations.push({
        category: 'public-api',
        severity: 'breaking',
        symbolPath: name,
        baseline: name,
        candidate: '(missing)',
        message: `Enum ${codeSpan(name)} exists in baseline but not in generated output`,
      });
      continue;
    }

    const candValueToMembers = new Map<string | number, string[]>();
    for (const [candMember, candValue] of Object.entries(candEnum.members)) {
      const existing = candValueToMembers.get(candValue);
      if (existing) {
        existing.push(candMember);
      } else {
        candValueToMembers.set(candValue, [candMember]);
      }
    }

    let enumMatch = true;
    for (const [member, value] of Object.entries(baseEnum.members)) {
      if (candEnum.members[member] === value) {
        continue;
      }

      const valueMatches = candValueToMembers.get(value);
      if (valueMatches && valueMatches.length > 0) {
        violations.push({
          category: 'signature',
          severity: 'warning',
          symbolPath: `${name}.${member}`,
          baseline: `${member}=${String(value)}`,
          candidate: `${valueMatches[0]}=${String(value)}`,
          message: `Enum member name differs for ${codeSpan(`${name}.${member}`)} (value ${codeSpan(value)} preserved as ${codeSpan(valueMatches[0])})`,
        });
        continue;
      }

      const lowerValue = String(value).toLowerCase();
      const caseInsensitiveMatch = [...candValueToMembers.entries()].find(
        ([candVal]) => String(candVal).toLowerCase() === lowerValue,
      );
      if (caseInsensitiveMatch) {
        violations.push({
          category: 'signature',
          severity: 'warning',
          symbolPath: `${name}.${member}`,
          baseline: `${member}=${String(value)}`,
          candidate: `${caseInsensitiveMatch[1][0]}=${String(caseInsensitiveMatch[0])}`,
          message: `Enum member value case differs for ${codeSpan(`${name}.${member}`)} (baseline ${codeSpan(value)} vs candidate ${codeSpan(caseInsensitiveMatch[0])})`,
        });
        continue;
      }

      const isExtractionArtifact =
        String(value) === member || member === 'JsonEnumDefaultValue' || member === 'JsonProperty';
      if (isExtractionArtifact) {
        violations.push({
          category: 'signature',
          severity: 'warning',
          symbolPath: `${name}.${member}`,
          baseline: String(value),
          candidate: '(extraction artifact)',
          message: `Enum member ${codeSpan(`${name}.${member}`)} appears to be an extraction artifact`,
        });
        continue;
      }

      violations.push({
        category: 'signature',
        severity: 'breaking',
        symbolPath: `${name}.${member}`,
        baseline: String(value),
        candidate: member in candEnum.members ? String(candEnum.members[member]) : '(missing)',
        message: `Enum member mismatch for ${codeSpan(`${name}.${member}`)}`,
      });
      enumMatch = false;
    }
    if (enumMatch) {
      preserved++;
    }
  }

  // Check for new enums (additions)
  for (const name of Object.keys(candidate.enums)) {
    if (!baseline.enums[name]) {
      additions.push({ symbolPath: name, symbolType: 'enum' });
    }
  }

  // Diff barrel exports
  for (const [path, baseExports] of Object.entries(baseline.exports)) {
    const candExports = candidate.exports[path];
    if (!candExports) {
      for (const exp of baseExports) {
        violations.push({
          category: 'export-structure',
          severity: 'warning',
          symbolPath: `exports[${path}].${exp}`,
          baseline: exp,
          candidate: '(missing)',
          message: `Export ${codeSpan(exp)} from ${codeSpan(path)} not found in generated output`,
        });
      }
      continue;
    }
    const candSet = new Set(candExports);
    for (const exp of baseExports) {
      if (!candSet.has(exp)) {
        violations.push({
          category: 'export-structure',
          severity: 'warning',
          symbolPath: `exports[${path}].${exp}`,
          baseline: exp,
          candidate: '(missing)',
          message: `Export ${codeSpan(exp)} from ${codeSpan(path)} not found in generated output`,
        });
      }
    }
  }

  return {
    preservationScore: totalBaseline > 0 ? Math.round((preserved / totalBaseline) * 100) : 100,
    totalBaselineSymbols: totalBaseline,
    preservedSymbols: preserved,
    violations,
    additions,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers (legacy)
// ---------------------------------------------------------------------------

function signaturesMatch(baseline: ApiMethod, candidate: ApiMethod): boolean {
  if (baseline.returnType !== candidate.returnType) return false;
  for (let i = 0; i < baseline.params.length; i++) {
    const baseParam = baseline.params[i];
    const candParam = candidate.params[i];
    if (!candParam) return false;
    if (baseParam.type !== candParam.type) return false;
    if (baseParam.name !== candParam.name) return false;
  }
  for (let i = baseline.params.length; i < candidate.params.length; i++) {
    if (!candidate.params[i].optional) return false;
  }
  return true;
}

function formatSignature(method: ApiMethod): string {
  const params = method.params.map((p) => `${p.name}${p.optional ? '?' : ''}: ${p.type}`).join(', ');
  return `(${params}) => ${method.returnType}`;
}
