/**
 * Materialize an inline schema that is not a model field — a response
 * header, a `default`/`nXX` body, a secondary content type — under names no
 * other model owns, through the extractor every field goes through.
 *
 * The schema is extracted as if it were a property of a parent (or of no
 * parent), so every shape a field can take is materialized under the name
 * `schemaToTypeRef` references it by, by construction. The resulting models
 * are checked against a spec-wide registry of model shapes; the rules for a
 * taken name are the same everywhere this is used (see
 * `materializeInlineSchema`). Some sites are not typed as a field is. Such
 * a site gives the function that types it (`InlineSchemaTyper`). The same
 * rules apply to the models of that function.
 */
import type { EnumRef, EnumValue, Model, TypeRef } from '../ir/types.js';
import { collectModelTypeRefs, renameModelRefs, renameTypeRefModels, walkTypeRef } from '../ir/types.js';
import { numberedName, toPascalCase } from '../utils/naming.js';
import { enumValuesOf, sameEnumShape } from './enum-members.js';
import type { SchemaObject } from './schemas.js';
import { isComponentModelRef, rehearse, schemaToTypeRef } from './schemas.js';
import {
  deprecatedFoldWarning,
  extractInlineModelsFromProperties,
  foldLiveCopy,
  looserFields,
  modelFingerprint,
  modelShares,
  qualifyInlineModelName,
  shapeFingerprint,
} from './inline-models.js';
import { yieldBodyNames, yieldsAmong, type BodyNameYields } from './contested-body-names.js';

// The model-shape fingerprint lives beside the schema-shape key in
// inline-models.ts, where the extractor compares models too; re-exported here
// for the registry's readers.
export { modelFingerprint };

/**
 * Spec-wide record of every name an inline model must not silently reuse:
 * the component models and the models their fields mint (seeded up front,
 * each with the model itself), each operation's primary response and
 * request body models, each header, body and parameter model materialized
 * so far — and every enum name, component or minted (`reserveEnumNames`),
 * since a model and an enum under one name reach an emitter as one public
 * symbol (a name a model component and an enum component both hold, the
 * document's own clash, keeps the model's entry; see `reserveEnumNames`).
 * A model's entry carries its shape fingerprint, so a model whose
 * shape the owner shares can take the name (`ownerShares`), and — for
 * operation-owned models — which operation produced it, so a collision
 * inside one operation can be told apart from one across operations. An
 * enum's entry carries `ENUM_NAME_FINGERPRINT`, which no model's fingerprint
 * equals, so a model minted under an enum's name always clashes and moves on.
 */
export type InlineModelRegistry = Map<string, InlineModelOwner>;

export interface InlineModelOwner {
  fingerprint: string;
  operation?: string;
  /**
   * The owner itself, for a model the document declares — a component schema
   * or a model a component's field minted — which shares its name with every
   * shape it admits (`modelShares`). Absent for an operation's model, which
   * shares its name on an identical fingerprint only — and, at the sites of
   * its own operation that fold their copies, with a copy identical but for
   * the model's own `deprecated` (`MaterializeInlineOptions.kept`).
   */
  model?: Model;
  /**
   * Set when `model` is a model a component's field minted rather than a
   * component schema: it still shares its name with a deprecated copy while
   * deprecated, where a deprecated component shares it with none
   * (`ownerFlagAdmits`, #441).
   */
  fieldMinted?: boolean;
}

/**
 * A definition a site's operation keeps for the copies its sites declare
 * (`MaterializeInlineOptions.kept`): the model, and its shape as it settled
 * — `shapeFingerprint` when the model was minted, under the names its
 * references carried then. A copy is compared with that shape, never with
 * the model as it stands (`keptTwin`): a caller may since have moved the
 * model and the models it nests to other names (`stepSecondaryBody`), and
 * the same schema read again still mints the names it settled on.
 */
export interface KeptDefinition {
  model: Model;
  shape: string;
}

/**
 * Whether the owner of a name shares it with `model`, whose fingerprint is
 * `fingerprint`: a declared model (`owner.model`) when it admits the shape
 * (`modelShares`: the same fields and types, the owner no stricter on
 * requiredness or nullability, everything else identical, the model's own
 * `deprecated` read apart — a live owner shares with a copy of either flag,
 * a deprecated component with none, so a deprecated header or parameter
 * model beside a deprecated component takes the qualified name its live
 * self takes (#441), a deprecated field model (`owner.fieldMinted`) only
 * with a deprecated copy), and an operation's model when the fingerprints
 * agree, flag included — the one exception being a copy the site's own
 * operation folds onto the definition it keeps, which the trial reads beside
 * this (`keptTwin`, #672). A shape the SDK sends (`sent`: a request body, a
 * parameter) shares a declared model's name on an identical shape only, the
 * flag read the same way: typed as a looser component, a caller could leave
 * out what the operation requires. The one question every clash check
 * below asks.
 */
export function ownerShares(owner: InlineModelOwner, model: Model, fingerprint: string, sent = false): boolean {
  return owner.model ? modelShares(owner.model, model, sent, !!owner.fieldMinted) : owner.fingerprint === fingerprint;
}

/**
 * The fingerprint an enum name is registered under. Every model fingerprint
 * (`modelFingerprint`) carries a `#` between its fields and the rest, so no
 * model can match this and share an enum's name.
 */
export const ENUM_NAME_FINGERPRINT = 'enum';

/** Record every model of `models` the registry does not know yet as owned by `operation`; the first owner keeps a name. */
export function registerInlineModels(registry: InlineModelRegistry, models: Model[], operation?: string): void {
  for (const model of models) {
    if (registry.has(model.name)) continue;
    registry.set(model.name, { fingerprint: modelFingerprint(model), operation });
  }
}

/**
 * Record every name of `names` the registry does not know yet as an enum's,
 * so no inline model is materialized under it (`ENUM_NAME_FINGERPRINT`),
 * owned by `operation` when one of that operation's own references carries
 * the enum — so a deferred model of the operation that derives the name is
 * qualified by location, as one that clashes with the operation's models is
 * (`deferredNamingStem`) — and by no operation for a component enum's name
 * or one a component's field or a shared companion carries, which reads as
 * a clash with a component. A name a model or an earlier enum already owns
 * keeps its entry: the first owner keeps a name, and a model's is the
 * document's own clash, not one the registry can move — a model component
 * and an enum component whose keys resolve to one name (`Size: { type:
 * 'object', properties }` beside `Sizes: { type: 'string', enum }`, both
 * `Size`; #668), which `extractSchemas` keeps both of and reports
 * (`[oagen] Warning: Component schemas "Size" (a model) and "Sizes" (an
 * enum) both resolve to "Size" — keeping both, each $ref typed as the
 * component it names; a schemaNameTransform can give one a name of its
 * own`), and which a `schemaNameTransform` returning another name for one
 * of the keys (its `originalName`) parts. The model's entry stands, so an
 * inline model of that name shares the component when the component admits
 * its shape (`ownerShares`), as it does with no enum of the name.
 */
export function reserveEnumNames(registry: InlineModelRegistry, names: Iterable<string>, operation?: string): void {
  for (const name of names) {
    if (!registry.has(name)) registry.set(name, { fingerprint: ENUM_NAME_FINGERPRINT, operation });
  }
}

/**
 * One site's settlement, kept for the sites of the same bare name after it:
 * the stem it settled on and, in order, every rename made under that stem —
 * the ones `renameClashing` made (`Circle` → `BodyCircle`) and the ones it
 * replayed from an earlier site. A later site trying the stem replays the
 * renames on its own trial before comparing (`runTrial`), so a schema
 * identical to the earlier site's builds exactly the earlier site's names
 * and shares every model; compared as extracted, its root would still
 * reference `Circle`, fingerprint differently from the earlier root, and a
 * second root and child would be minted.
 */
export interface SettledSite {
  stem: string;
  renames: ReadonlyArray<readonly [from: string, to: string]>;
  /**
   * The site's members when it is itself an inline enum — a body written as
   * an `enum:` list, or an array of one, which mints no model. A later enum
   * site shares the stem only on the same members (`sameEnumShape`), and a
   * site that mints a model never does (`shares`). Unset for a site that
   * produced a model, and in the string form (`SiblingStems`); a site that
   * produced neither a model nor an enum records no settlement (`commit`).
   */
  enumValues?: readonly EnumValue[];
}

/**
 * The settlements of the sites that derive from one bare name — the same
 * header on several status codes or operations, one media type's inline body
 * on several status codes — in the order the sites were resolved, one per
 * stem: the one container `materializeInlineSchema` writes to. The caller
 * creates it (`createSiblingSites`) and hands the same object to every site
 * of the bare name. Each call reads `settled`, tries those stems right after
 * the bare name (the bare name itself with the renames of the site that
 * settled on it) — or before its first candidate, for a site with no bare
 * name (`siblingsFirst`) — so a shape identical to an earlier site's shares
 * that site's model under whichever stem it took (a 202's `…Response201`,
 * not a fresh `…Response202`), and a different shape steps past them to the
 * site's own candidates; then it appends the site it settles — the only
 * argument a call mutates, and only this field of it. A site tries only the
 * stems it could share: a site that mints a model those a model settled on,
 * one that is itself an inline enum those an enum of the same members
 * settled on (`SettledSite.enumValues`, `shares`). A site that produced
 * neither — a primitive body, an array of primitives, a `$ref` to a
 * component — owns no name under its stem and records nothing, so no later
 * site takes the free stem it sat on (`commit`).
 */
export interface SiblingSites {
  /** The settlements so far, in the order the sites were resolved; appended to by `materializeInlineSchema`. */
  readonly settled: SettledSite[];
}

/**
 * A settlement container for one bare name: empty, or seeded from `stems` —
 * the earlier string form (`SiblingStems`) read as settlements without
 * renames. The strings are copied, never written.
 */
export function createSiblingSites(stems: SiblingStems = []): SiblingSites {
  return { settled: stems.map((stem) => ({ stem, renames: [] })) };
}

/**
 * The form `siblings` took before a settlement carried its renames: the
 * stems earlier sites settled on, and nothing else. Read-only in type
 * (`readonly`, so a push is a type error) and in fact: `materializeInlineSchema`
 * copies it into a container of its own (`siblingSitesOf`), to the same result
 * a `SiblingSites` would give, and records this call's settlement in that
 * private container only — the array given, empty or frozen, is never
 * touched. A caller that wants the sites after this one to see the settlement
 * creates a `SiblingSites` and passes it to each of them.
 */
export type SiblingStems = readonly string[];

/**
 * The form `siblings` took between the string form and the container: a
 * bare list of settlements. Accepted so a caller on that form keeps
 * compiling. A non-empty list is used as the container's `settled` list
 * itself — this call appends to it, as it did then. An empty array has no
 * element to tell it from the string form, so it is read as that form:
 * read-only, never written (`siblingSitesOf`).
 */
export type SettledSites = SettledSite[];

export interface MaterializeInlineOptions {
  /**
   * The property name to extract the schema under for the `index`-th stem:
   * the bare name first, then whatever qualifies it (a status code, an
   * operation, a numeric suffix). `firstClashOwners` is who owned the names
   * the first trial clashed with, for a caller that orders its candidates by
   * where the clash came from; empty while nothing has clashed.
   */
  stem: (index: number, firstClashOwners: InlineModelOwner[]) => string;
  /**
   * The settlements of the earlier sites of the same bare name, whose stems
   * are tried between the bare name and the caller's other candidates with
   * their renames replayed, and which this site's settlement is appended to:
   * a `SiblingSites` container the caller created, or a non-empty bare list
   * of settlements (`SettledSites`) — in either, the settled list is the one
   * thing this call mutates — or the read-only string form, `SiblingStems`,
   * copied into a container of this call's own; an empty array is read as
   * the string form. Absent, only the caller's candidates are tried and
   * nothing is recorded.
   */
  siblings?: SiblingSites | SettledSites | SiblingStems;
  /**
   * Set for a site with no bare name — a later status code's secondary
   * body, whose first candidate already carries its status code
   * (workos/oagen#538): the stems its `siblings` settled on are tried before
   * its candidates rather than between the first and the rest, so a 202
   * body identical to the 201's shares `…Response201` instead of taking a
   * free `…Response202`, and a different one steps to `…Response202`. A
   * body that is itself an inline enum clashes on nothing, so it shares a
   * sibling's stem only when that sibling is an enum of the same members
   * (`SettledSite.enumValues`): a 202 enum `[c, d]` beside a 201 enum
   * `[a, b]` is `…Response202`, as an object body there would be, and a
   * 202 enum `[a, b]` shares `…Response201`.
   */
  siblingsFirst?: boolean;
  /** The parent the schema is a property of; none for a body. */
  parentName?: string;
  componentSchemas?: Record<string, SchemaObject>;
  registry: InlineModelRegistry;
  /** Recorded as the owner of every model registered here. */
  operation?: string;
  /** The schema is what the SDK sends (a request body, a parameter): a component shares its name only on an identical shape (`ownerShares`). */
  sent?: boolean;
  /**
   * The names the site's operation gives up to another operation, each with
   * the name it takes instead (`resolveContestedBodyNames`, #683). Every
   * trial moves them before it is compared with the registry (`runTrial`),
   * so the models are compared, registered and returned under the names
   * they end with, whichever of the two operations is read first.
   */
  yields?: BodyNameYields;
  /**
   * The definitions the site's operation keeps for the copies its sites of
   * this kind declare, by name: every model an earlier call given this map
   * minted, with its shape as it settled (`KeptDefinition`), to which this
   * call adds its own. Given by one operation's
   * success bodies for their array items (`ItemSettlement.kept`, #672) and,
   * apart from those, for the secondary media-type bodies of its success
   * entries (`DeferredInlineType.kept`) — the sites whose copies the
   * operation folds into one model, as it folds two success bodies that
   * resolve to one name (`extractResponses`, #630).
   * A model of the trial named like one of them and of its shape but for
   * the model's own `deprecated` (`keptTwin`) shares the name where the
   * registry alone, which reads an operation's model flag included
   * (`ownerShares`), would send the site to its next candidate, and is
   * folded onto the kept definition at commit (`foldLiveCopy`): the
   * definition stays, live while any copy is and documented as the first
   * live copy is, and the registry's entry follows its flag. A definition is
   * filed under the name it settled on and read under it, by the shape it
   * settled with, even once the caller has renamed the model or the models
   * it nests, as the registry still files it; the caller repoints what
   * shares it. The map is the
   * operation's identity here: a name another operation minted is never in
   * it, whatever the two operations are called, so across operations the
   * flag stays part of the shape. Absent, an operation's model shares its
   * name on an identical fingerprint only.
   */
  kept?: Map<string, KeptDefinition>;
  /**
   * The function that types the schema in each trial (`InlineSchemaTyper`),
   * for a site that is not typed as a field is. A media type of a request
   * body outside the pick gives the function that types a request body
   * (`typeRequestBodySchema`). When this is absent, a trial types the schema
   * as a property of `parentName`.
   */
  typer?: InlineSchemaTyper;
  /** Where the materialized models go. */
  models: Model[];
}

/**
 * A function that types a schema under one candidate property name. It
 * returns the type and the models that the schema mints: a new type and a
 * new list for each call. Each trial relies on three rules:
 *
 *   - The root model, when the schema mints one, has the name that a field
 *     model of that property has: the property name in PascalCase, under
 *     `parentName` when the site has one (`qualifyInlineModelName`). A name
 *     that comes from the position of a schema moves with the property
 *     name, so a step of the stem clears a clash on it.
 *   - A name in `reserved` belongs to another shape in the registry. The
 *     function steps around it where its naming rule can.
 *   - A `ModelRef` built from a `$ref` to a component has the component
 *     mark (`isComponentModelRef`), as `schemaToTypeRef` sets it. So a
 *     rename does not repoint it (`componentModelRefTargets`).
 */
export type InlineSchemaTyper = (
  schema: SchemaObject,
  propertyName: string,
  reserved: ReadonlySet<string> | undefined,
) => { type: TypeRef; models: Model[] };

/**
 * Attempts before the loop gives up moving names and numbers the clashing
 * ones in place. Each attempt either reserves names or advances the stem, and
 * the fixed-point test below stops it long before this; the cap is the
 * guarantee that no input can keep it going.
 */
const MAX_ATTEMPTS = 32;

/**
 * Rename rounds before settling gives up. Every rename picks a name nothing
 * owns and nothing in the trial uses, so each round settles at least one
 * model for good and the rounds end within the trial's size; the cap only
 * backs that.
 */
const MAX_RENAME_ROUNDS = 64;

/**
 * Type `schema` and materialize every model it names into `options.models`,
 * under names the registry does not already give another shape.
 *
 * A trial extracts the schema under the current stem, moves what the site's
 * operation gives up to another operation to the name it takes instead
 * (`options.yields`, #683), and compares every model
 * it minted with the registry: a name whose owner shares it (`ownerShares`:
 * a component or a component field's model admits the shape, an operation's
 * model has the identical one) is shared, so a header or body a component
 * admits simply references it, and so is a name under which the site's own
 * operation keeps a definition of the model's shape but for the model's own
 * `deprecated` (`options.kept`, `keptTwin`: the items of one operation's
 * success bodies, and the secondary bodies of its success entries, #672);
 * any other owned name clashes. On a clash the
 * loop makes the cheapest move that can still change something:
 *
 *   1. reserve the clashing names — a `oneOf`/`anyOf` variant named from its
 *      own `title` or const (`Circle`) is minted from the schema, not the
 *      stem, so no stem would move it; reserved, variant naming steps around
 *      it the way it steps around a sibling's model (`CircleListPetsDefault…`);
 *   2. when every clashing name is already reserved and still minted (the
 *      root, nested objects, array items: names derived from the stem),
 *      advance the stem (`…2`, `…3`, or the caller's qualified candidates).
 *
 * The clashing set is compared between attempts: when a stem advance leaves
 * it unchanged, neither move can clear it (a titled variant nested below the
 * top level, where the reservation does not reach) — the fixed point — and
 * the loop stops rather than retrying forever. The earlier trial is then kept
 * and settled in place (`renameClashing`): the clashing names themselves are
 * renamed, qualified by the root model name (`ListPetsDefaultResponseCircle`)
 * then numbered, with every reference among the trial's models and in the
 * returned type rewritten to match; and because renaming a child changes its
 * parent's shape, the trial is checked again on its new fingerprints, so a
 * parent that matched a registered model before and differs from it now
 * moves to the next free stem with its children, instead of being dropped at
 * commit as already defined. That rewrite cannot tell an inline model's
 * reference from a `$ref` to a component MODEL of the same name, so a schema
 * that both inlines a clashing `Circle` and references component model
 * `Circle` fails loudly instead (`componentModelRefTargets`). A component
 * ENUM of the name is no such bar: a `$ref` to it is an `EnumRef`, which the
 * rewrite never touches, so the inline `Circle` is renamed under the root
 * and the enum reference stays. A rename replayed from an earlier site that
 * such a `$ref` to a component model would make unsafe is skipped, not failed
 * (`runTrial`).
 *
 * The stems are tried in the order `candidateStem` gives: the caller's bare
 * name, then the stems earlier sites of the same bare name settled on
 * (`options.siblings`), then the caller's own qualified candidates — or,
 * for a site with no bare name (`options.siblingsFirst`), the siblings'
 * stems and then every candidate of the caller's; a sibling's stem is tried
 * only by a site that could share it — a model's by one that mints a model,
 * an enum's by an enum of the same members (`shares`). A trial under
 * an earlier site's stem replays that site's renames first, so the
 * `application/vnd.pet+json` body of a 202 tries the `…Response201` its 201
 * settled on before its own `…Response202`, and shares the 201's models when
 * the shapes are identical — nested `…Response201Circle` included — where a
 * name-only comparison would mint a second model of the same shape. The
 * site's own settlement — the stem the trial was under or the one its root
 * moved to, with the renames made under it — is appended to
 * `options.siblings` for the sites after it.
 */
export function materializeInlineSchema(schema: SchemaObject, given: MaterializeInlineOptions): TypeRef {
  const siblings = siblingSitesOf(given.siblings);
  const options: ResolvedOptions = { ...given, siblings };
  // Read only where there are siblings to share with, or to be shared by.
  options.enumSite = siblings && enumSiteValues(schema, options);
  const { registry } = options;
  const reserved = new Set<string>();
  let stemIndex = 0;
  let firstClashOwners: InlineModelOwner[] = [];
  const candidateAt = (index: number): Candidate => candidateStem(index, options, firstClashOwners);
  // The last clashing trial and the move made after it.
  let previous: (Attempt & { move: 'reserve' | 'stem' }) | undefined;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { trial, kept } = attemptTrial(schema, candidateAt(stemIndex), reserved, options);
    if (trial.clashing.length === 0) return commit(kept(), options);

    if (firstClashOwners.length === 0) {
      firstClashOwners = trial.clashing.map((name) => registry.get(name)).filter((o): o is InlineModelOwner => !!o);
    }
    const unreserved = trial.clashing.filter((name) => !reserved.has(name));
    if (unreserved.length > 0) {
      for (const name of unreserved) reserved.add(name);
      previous = { trial, kept, move: 'reserve' };
      continue;
    }
    if (previous?.move === 'stem' && sameNames(previous.trial.clashing, trial.clashing)) {
      // The stem advance changed nothing: the fixed point. The earlier of the
      // two identical trials carries the lower stem, so it is the one kept.
      return commit(renameClashing(previous.kept(), options, candidateAt), options);
    }
    stemIndex++;
    previous = { trial, kept, move: 'stem' };
  }

  return commit(renameClashing(previous!.kept(), options, candidateAt), options);
}

/** One trial of the loop, and the trial to commit when the loop keeps it. */
interface Attempt {
  trial: Trial;
  kept: () => Trial;
}

/**
 * Run one trial under `candidate`. Without a typer, `kept` gives the trial
 * itself. A site with a typer of its own types the schema in each trial, and
 * the typer can warn. So each trial of such a site is a rehearsal
 * (`rehearse`), and `kept` runs the same trial one more time with its
 * warnings. Thus the site gives each warning one time, for the names that
 * it ends with, and not one time for each name that the loop tries.
 */
function attemptTrial(
  schema: SchemaObject,
  candidate: Candidate,
  reservedNames: Set<string>,
  options: ResolvedOptions,
): Attempt {
  if (!options.typer) {
    const trial = runTrial(schema, candidate, reservedNames, options);
    return { trial, kept: () => trial };
  }
  // The loop adds names to `reservedNames` after this trial: keep the set as it is now.
  const reserved = new Set(reservedNames);
  const trial = rehearse(() => runTrial(schema, candidate, reserved, options));
  return { trial, kept: () => runTrial(schema, candidate, reserved, options) };
}

/**
 * `MaterializeInlineOptions` with `siblings` in the one form the loop reads
 * (`siblingSitesOf`) and, once there are siblings, the site's own members
 * when it is itself an inline enum (`enumSiteValues`).
 */
interface ResolvedOptions extends Omit<MaterializeInlineOptions, 'siblings'> {
  siblings?: SiblingSites;
  enumSite?: readonly EnumValue[];
}

/**
 * `siblings` as the loop reads it, the three accepted forms told apart by
 * shape, never by emptiness: the `SiblingSites` container as given (it
 * carries `settled`) — the very object, since this call's settlement is
 * appended to it; a non-empty array of settlement objects (`SettledSites`),
 * wrapped as the container's settled list itself, so the call appends to the
 * caller's list as it did on that form; and an array of strings
 * (`SiblingStems`) — an empty array among them, which has no element to say
 * otherwise — copied into a fresh container (`createSiblingSites`), so the
 * array given is only read. Absent stays absent.
 */
function siblingSitesOf(siblings: SiblingSites | SettledSites | SiblingStems | undefined): SiblingSites | undefined {
  if (siblings === undefined) return undefined;
  if ('settled' in siblings) return siblings;
  if (siblings.length > 0 && typeof siblings[0] !== 'string') return { settled: siblings as SettledSites };
  return createSiblingSites(siblings as SiblingStems);
}

/** A stem to try, with the renames to replay on the trial extracted under it (none for the caller's own candidates). */
interface Candidate {
  stem: string;
  renames: SettledSite['renames'];
}

/**
 * The `index`-th candidate to try: the caller's bare name (its first
 * candidate) — with the renames of the earlier site that settled on that
 * very stem, when one did — then each other stem an earlier site of the same
 * bare name settled on (`options.siblings`) that this site could share
 * (`shares`), with its renames, then the caller's other candidates in the
 * caller's order, leaving out any stem a sibling settled on, shareable or
 * not — the same stem tried twice in a row would read to the fixed-point
 * test as an advance that changed nothing, and a stem an enum of other
 * members or a model settled on names that site, not this one. A site with
 * no bare name (`options.siblingsFirst`) tries every shareable sibling's
 * stem first, then every candidate of the caller's, left out the same way.
 * The caller's candidates end in an unbounded numbered run, so at most as
 * many of them as there are siblings are left out and the search is bounded;
 * past the bound the caller's own `index`-th candidate is the fallback.
 */
function candidateStem(index: number, options: ResolvedOptions, firstClashOwners: InlineModelOwner[]): Candidate {
  const own = (i: number): string => options.stem(i, firstClashOwners);
  const sites = options.siblings?.settled ?? [];
  const bare = options.siblingsFirst ? undefined : own(0);
  if (bare !== undefined && index === 0) {
    return { stem: bare, renames: sites.find((site) => site.stem === bare)?.renames ?? [] };
  }
  // The candidates tried before the siblings' stems: the bare name, or none.
  const before = bare === undefined ? 0 : 1;
  const others = sites.filter((site) => site.stem !== bare && shares(options.enumSite, site));
  if (index - before < others.length) return others[index - before];
  const leftOut = (stem: string): boolean => sites.some((site) => site.stem === stem);
  let remaining = index - before - others.length + 1;
  for (let i = before; i <= index + sites.length; i++) {
    const stem = own(i);
    if (leftOut(stem)) continue;
    if (--remaining === 0) return { stem, renames: [] };
  }
  return { stem: own(index), renames: [] };
}

/**
 * Whether a site may share the stem an earlier sibling settled on: one that
 * mints a model shares a model's, and one that is itself an inline enum
 * (`enumSite`, its members) an enum's of the same members
 * (`SettledSite.enumValues`); every settlement is one or the other, since a
 * site that produced neither records none (`commit`). An enum site clashes on nothing in the
 * registry, so left to the trial it would settle on the first sibling's stem
 * whatever that sibling was, and the enum collector would then number it
 * past that sibling's name (`…Response201No2`) where the site's own status
 * code names it (`…Response202`), as it names an object body there.
 */
function shares(enumSite: readonly EnumValue[] | undefined, site: SettledSite): boolean {
  if (enumSite === undefined) return site.enumValues === undefined;
  return site.enumValues !== undefined && sameEnumShape(enumSite, site.enumValues);
}

/**
 * The members of a site that is itself an inline enum — a body written as an
 * `enum:` list, or an array of one, which mints no model — read off a silent
 * rehearsal of its type under its first candidate (`rehearse`; the members
 * do not depend on the stem); none for a site that mints a model or types a
 * primitive. Decides which sibling's stem the site may share (`shares`) and
 * is recorded with its settlement (`SettledSite.enumValues`).
 */
function enumSiteValues(schema: SchemaObject, options: ResolvedOptions): readonly EnumValue[] | undefined {
  const stem = options.stem(0, []);
  const ref = enumRefOf(
    rehearse(() =>
      options.typer ? options.typer(schema, stem, undefined).type : schemaToTypeRef(schema, stem, options.parentName),
    ),
  );
  return ref && enumValuesOf(ref);
}

/** The enum `type` is — itself, or through an array or nullable wrapper; none for any other type. */
function enumRefOf(type: TypeRef): EnumRef | undefined {
  if (type.kind === 'enum') return type;
  if (type.kind === 'array') return enumRefOf(type.items);
  if (type.kind === 'nullable') return enumRefOf(type.inner);
  return undefined;
}

interface Trial {
  schema: SchemaObject;
  propertyName: string;
  reserved: ReadonlySet<string> | undefined;
  models: Model[];
  fingerprints: Map<Model, string>;
  /** Names the registry gives another shape, sorted. */
  clashing: string[];
  /**
   * Set once the trial's references have been rewritten and the type must
   * not be rebuilt. A site with a typer of its own
   * (`MaterializeInlineOptions.typer`) sets it from the start: one call
   * gives the type and the models, and no other call can rebuild the type.
   */
  type?: TypeRef;
  /**
   * The stem the root is settled under — the trial's own, or the one the root
   * moved to in `renameClashing`; unset when the root was numbered in place
   * and no stem names it. Recorded for the site's siblings at commit.
   */
  settledStem: string | undefined;
  /** Every rename made on the trial so far, in order: replayed from an earlier site, then `renameClashing`'s own. */
  renames: Array<readonly [string, string]>;
}

/**
 * The models that one trial mints for `schema` under `propertyName`. A site
 * with a typer of its own (`MaterializeInlineOptions.typer`) gets its type
 * here too. Without a typer, the schema is extracted as a property of
 * `options.parentName`. The trial then builds the type only when it needs
 * it (`runTrial`, `commit`, `renameClashing`), from the same property name
 * and the same reserved names.
 */
function typeTrial(
  schema: SchemaObject,
  propertyName: string,
  reserved: ReadonlySet<string> | undefined,
  options: ResolvedOptions,
): { models: Model[]; type?: TypeRef } {
  if (options.typer) return options.typer(schema, propertyName, reserved);
  const models: Model[] = [];
  extractInlineModelsFromProperties(
    { properties: { [propertyName]: schema } },
    models,
    options.parentName,
    options.componentSchemas,
    undefined,
    reserved,
  );
  return { models };
}

/**
 * Extract the schema under the candidate's stem and compare every model with
 * the registry. The candidate's renames — an earlier site's, see
 * `SettledSite` — are replayed first, each only where it applies: the model
 * to move must be among the trial's, the name moved to free in it, and the
 * name moved not one this schema `$ref`s as a component model
 * (`renameModel`), so a schema that differs from the earlier site's (no
 * `Circle` to move, a model of its own already named `BodyCircle`, or an
 * inline `Circle` beside a `$ref` to component `Circle`, which the rewrite
 * could not tell apart) is compared as extracted and settles on its own
 * merits — an inline `Circle` of the component's shape shares the component,
 * and the root takes the site's own next candidate — rather than failing the
 * parse. A replayed rename rewrites the type as the settling pass does, so
 * the type is kept with the trial.
 */
function runTrial(
  schema: SchemaObject,
  candidate: Candidate,
  reservedNames: Set<string>,
  options: ResolvedOptions,
): Trial {
  const { stem: propertyName } = candidate;
  const reserved = reservedNames.size > 0 ? new Set(reservedNames) : undefined;
  const typed = typeTrial(schema, propertyName, reserved, options);
  const { models } = typed;
  const renames: Array<readonly [string, string]> = [];
  // A site with a typer of its own has its type from the start. One call
  // gives the type and the models, and no other call can rebuild the type.
  let type: TypeRef | undefined = typed.type;
  if (candidate.renames.length > 0) {
    const rewritten = type ?? schemaToTypeRef(schema, propertyName, options.parentName, undefined, reserved);
    const referenced = componentModelRefTargets(rewritten, models);
    for (const [from, to] of candidate.renames) {
      if (!models.some((model) => model.name === from) || models.some((model) => model.name === to)) continue;
      if (!renameModel(models, rewritten, referenced, from, to)) continue;
      renames.push([from, to]);
    }
    if (renames.length > 0) type = rewritten;
  }
  // What the operation gives up to another (`MaterializeInlineOptions.yields`)
  // leaves its name here, before the comparison below: the other operation's
  // model of that name, when it is registered already, is then no clash, and
  // the stem never steps for it.
  if (options.yields && yieldsAmong(options.yields, models)) {
    type ??= schemaToTypeRef(schema, propertyName, options.parentName, undefined, reserved);
    yieldBodyNames(options.yields, [type], models);
  }
  const fingerprints = new Map(models.map((model) => [model, modelFingerprint(model)]));
  const clashing = models
    .filter((model) => {
      const owner = options.registry.get(model.name);
      return owner !== undefined && !sharesName(owner, model, fingerprints.get(model)!, options);
    })
    .map((model) => model.name)
    .sort();
  return { schema, propertyName, reserved, models, fingerprints, clashing, type, settledStem: propertyName, renames };
}

/**
 * Whether a model of the trial shares the name it was minted under: with
 * the name's owner (`ownerShares`), or with the definition the site's own
 * operation keeps under it (`keptTwin`). The one question every clash check
 * of the loop asks, so the trial, the settling pass and the commit agree on
 * which names are shared.
 */
function sharesName(owner: InlineModelOwner, model: Model, fingerprint: string, options: ResolvedOptions): boolean {
  return ownerShares(owner, model, fingerprint, options.sent) || keptTwin(model, options) !== undefined;
}

/**
 * The definition the site's operation keeps under `model`'s name
 * (`MaterializeInlineOptions.kept`) when `model` is a copy of it but for
 * the model's own `deprecated` (`shapeFingerprint`: the same fields, each
 * with the same type, requiredness, limits and flag, and the same
 * properties of the model beside its flag — a field's own `deprecated`, a
 * limit or another field type is another shape); none otherwise, and none
 * for a site given no such definitions. The definition is read as it
 * settled (`KeptDefinition.shape`), under the name the registry files it
 * by, whatever it and the models it nests are called since: a later step
 * may have moved a `201`'s `ListPetsResponseItem { owner:
 * ListPetsResponseItemOwner }` to `ListPetsResponse201Item { owner:
 * ListPetsResponse201ItemOwner }` (`stepSecondaryBody`), and the same
 * schema read again, from another path that `$ref`s the Path Item, still
 * mints the first pair of names — compared with the model as it stands,
 * the copy would differ in its child's name and take a model of its own.
 * The caller repoints the site that shares it to where the definition
 * moved (`followMovedItems`).
 */
function keptTwin(model: Model, options: ResolvedOptions): Model | undefined {
  const kept = options.kept?.get(model.name);
  return kept !== undefined && kept.shape === shapeFingerprint(model) ? kept.model : undefined;
}

function sameNames(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((name, i) => name === b[i]);
}

/**
 * Register and emit the trial's new models. A name the registry already owns
 * is shared only when the owner shares it (`ownerShares`) — decided on the
 * trial's final models, after every rename — so a model whose references were
 * rewritten is never dropped as "already defined" in favour of an owner that
 * no longer matches it. A deprecated model a live declared owner shares its
 * name with is dropped the same way, with the warning the merge passes give
 * such a copy, once per site. A copy of a definition the site's own
 * operation keeps under the name, identical but for the model's own
 * `deprecated` (`keptTwin`), is folded onto that definition and dropped,
 * silently, as two success bodies of one operation are folded
 * (`foldLiveCopy`): the definition goes live when it was deprecated and the
 * copy is not, documented as the copy is, and the registry's entry is
 * replaced by one of the live copy's fingerprint, which is the
 * definition's as it settled with the flag cleared — replaced, never
 * edited, since a rehearsal reads a shallow copy of the registry
 * (`bodyTypeNames`) — so every later comparison, this operation's or
 * another's, reads the model's flag as the IR will carry it. The trial has no
 * clash left when it gets here
 * (`runTrial` found none, or `renameClashing` cleared them all), so the
 * remaining branch is a guard against a regression, not an expected path.
 * The site's settlement — the stem it settled on, the renames made under it
 * and, for a site that is itself an inline enum, its members — is recorded
 * for its siblings, whether it minted models or shared every one of them; a
 * stem an earlier site already recorded keeps that site's. A site that
 * produced neither a model nor an enum — a primitive body, an array of
 * primitives, a `$ref` to a component — owns no name under its stem, so it
 * records no settlement: offered as a sibling's, the free stem would be
 * taken by the next object body of the group (a 202's `…Response201`
 * beside a 201 `type: string` body) and given up again once the primitive
 * body is removed.
 */
function commit(trial: Trial, options: ResolvedOptions): TypeRef {
  for (const model of trial.models) {
    const fingerprint = trial.fingerprints.get(model)!;
    const owner = options.registry.get(model.name);
    if (owner && ownerShares(owner, model, fingerprint, options.sent)) {
      // A deprecated copy a live declared model admits is announced once per
      // site, as the merge passes announce one (`settleSharedNames`), with
      // what the model, when looser, no longer holds the copy to.
      if (model.deprecated && owner.model && !owner.model.deprecated) {
        console.warn(deprecatedFoldWarning(model.name, looserFields(owner.model, model)));
      }
      continue;
    }
    const twin = owner && keptTwin(model, options);
    if (owner && twin) {
      if (foldLiveCopy(twin, model)) options.registry.set(model.name, { ...owner, fingerprint });
      continue;
    }
    if (owner !== undefined) {
      throw new Error(
        `Inline model "${model.name}" would overwrite a model of another shape; this is a bug in materializeInlineSchema.`,
      );
    }
    options.registry.set(model.name, { fingerprint, operation: options.operation });
    options.models.push(model);
    options.kept?.set(model.name, { model, shape: shapeFingerprint(model) });
  }
  const { siblings, enumSite: enumValues } = options;
  const { settledStem } = trial;
  const owns = trial.models.length > 0 || enumValues !== undefined;
  if (siblings && owns && settledStem !== undefined && !siblings.settled.some((site) => site.stem === settledStem)) {
    siblings.settled.push({ stem: settledStem, renames: [...trial.renames], ...(enumValues && { enumValues }) });
  }
  return trial.type ?? schemaToTypeRef(trial.schema, trial.propertyName, options.parentName, undefined, trial.reserved);
}

/**
 * Rename, in place, the model named `from` among `models` to `to` and rewrite
 * every reference to it — in the models' fields, in `type`, and in the inline
 * enums named from it (`CircleStatus` → `BodyCircleStatus`, since a component
 * enum `CircleStatus` of other values would otherwise be collected first and
 * the renamed model's field would point at it). Returns `false`, having
 * changed nothing, when `from` is a name the schema also `$ref`s as a
 * component model (`referenced`, see `componentModelRefTargets`): the rewrite
 * cannot tell the inline reference from the `$ref`, so the rename is unsafe
 * and the caller decides — the settling pass fails loudly, a sibling's replay
 * skips it (`runTrial`).
 */
function renameModel(
  models: readonly Model[],
  type: TypeRef,
  referenced: ReadonlySet<string>,
  from: string,
  to: string,
): boolean {
  if (referenced.has(from)) return false;
  const renames = new Map([[from, to]]);
  for (const model of models) {
    if (model.name === from) {
      model.name = to;
      // The inline enums of its fields were named from it (`CircleStatus`),
      // so they follow (`ListPetsDefaultResponseCircleStatus`): left as they
      // were, a component enum `CircleStatus` of other values would be
      // collected first and the renamed model's field would point at it.
      for (const field of model.fields) rewriteEnumPrefix(field.type, from, to);
    }
    // Fields, variants and discriminator mappings alike.
    renameModelRefs(model, renames);
  }
  renameTypeRefModels(type, renames);
  return true;
}

/**
 * Settle the fixed-point trial in place so it can be committed as it stands:
 * rename every model whose name the registry gives another shape, rewrite
 * every reference to it among the trial's models and in the returned type,
 * and check again, since renaming a child changes its parent's shape. Round
 * by round, until no name is owned by another shape:
 *
 *   - a clashing name other than the root — a titled or const-named variant
 *     the reservation did not reach — is qualified by the root model name
 *     (`ListPetsDefaultResponseCircle`), or kept as is when it already starts
 *     with it, then numbered until free;
 *   - a clashing root — its shape changed when a child under it moved, so a
 *     registered model of that name no longer matches it — moves the body to
 *     the next free stem the caller would have tried next
 *     (`ListPetsDefaultResponse2`; a header's qualified candidates), and with
 *     it every model named under it (`ListPetsDefaultResponse2Circle`), as a
 *     stem advance would have named them — except one whose name an
 *     owner that shares it already holds (`ownerShares`), which stays shared
 *     under that name with the moved parent still referencing it, exactly as
 *     it is shared when nothing moves.
 *
 * Every new name is one nothing owns and nothing in the trial uses, so a
 * renamed model can never clash again, a shared model never changes and so
 * never starts a round, and the rounds end within the trial's size. A name
 * the schema also `$ref`s as a component model cannot be rewritten safely
 * (see `materializeInlineSchema`) and fails loudly.
 *
 * `candidateAt` gives the stems in the order the loop tried them
 * (`candidateStem`), so a moved root takes the next free one of those; the
 * stem it moved to is the one recorded for the site's siblings, and a root
 * numbered in place when none is free records none. Every rename made here
 * is appended to the trial's, after any replayed from an earlier site, so a
 * later site can replay them all in order.
 */
function renameClashing(trial: Trial, options: ResolvedOptions, candidateAt: (index: number) => Candidate): Trial {
  const { registry } = options;
  const rootOf = (propertyName: string): string =>
    qualifyInlineModelName(toPascalCase(propertyName), options.parentName);
  let rootName = rootOf(trial.propertyName);
  let settledStem = trial.settledStem;
  // A trial that replayed an earlier site's renames carries its rewritten type.
  const type =
    trial.type ?? schemaToTypeRef(trial.schema, trial.propertyName, options.parentName, undefined, trial.reserved);
  const referenced = componentModelRefTargets(type, trial.models);
  const taken = new Set([...registry.keys(), ...trial.models.map((m) => m.name)]);

  /** `candidate(1)`, `candidate(2)`, ... until one nothing owns or uses; claimed. */
  const claim = (candidate: (n: number) => string): string => {
    let n = 1;
    let name = candidate(n);
    while (taken.has(name)) name = candidate(++n);
    taken.add(name);
    return name;
  };
  const rename = (from: string, to: string): void => {
    // Only a reference to a component MODEL of this name is indistinguishable
    // from the inline model's own references once both are plain names; a
    // reference to a component enum of the name is an `EnumRef`, which the
    // rewrite never touches, so the inline model is simply renamed past it.
    if (!renameModel(trial.models, type, referenced, from, to)) {
      throw new Error(
        `Inline schema "${from}" under ${rootName} has another shape than component "${from}", which the same ` +
          `schema also references; rename the inline schema's title or the component so the two can be told apart.`,
      );
    }
    trial.renames.push([from, to]);
  };

  let fingerprints = trial.fingerprints;
  let clashing = trial.clashing;
  for (let round = 0; clashing.length > 0; round++) {
    if (round >= MAX_RENAME_ROUNDS) {
      throw new Error(
        `Could not settle the inline models under ${rootName} in ${MAX_RENAME_ROUNDS} rounds; ` +
          `this is a bug in materializeInlineSchema.`,
      );
    }
    if (clashing.includes(rootName)) {
      const oldRoot = rootName;
      let movedRoot: string | undefined;
      settledStem = undefined;
      for (let index = 1; index <= MAX_RENAME_ROUNDS && movedRoot === undefined; index++) {
        const { stem } = candidateAt(index);
        const candidate = rootOf(stem);
        if (!taken.has(candidate)) {
          movedRoot = candidate;
          settledStem = stem;
        }
      }
      if (movedRoot === undefined) movedRoot = claim((n) => numberedName(oldRoot, n + 1));
      taken.add(movedRoot);
      // Decided per model, by shape: a model named under the root whose name
      // an owner that shares it already holds (a component that admits it,
      // an earlier operation's identical model) stays shared under that
      // name, exactly as it would had the root not moved, and the moved
      // parent keeps referencing it. The root itself, and every other model
      // named under it, moves.
      const moving = trial.models
        .filter((model) => {
          if (model.name === oldRoot) return true;
          if (!model.name.startsWith(oldRoot)) return false;
          const owner = registry.get(model.name);
          return owner === undefined || !sharesName(owner, model, fingerprints.get(model)!, options);
        })
        .map((model) => model.name);
      for (const name of moving) {
        const suffix = name.slice(oldRoot.length);
        const moved = `${movedRoot}${suffix}`;
        rename(name, name === oldRoot ? movedRoot : claim((n) => (n === 1 ? moved : numberedName(moved, n))));
      }
      rootName = movedRoot;
    } else {
      for (const name of clashing) {
        const base = name.startsWith(rootName) ? name : `${rootName}${name}`;
        rename(
          name,
          claim((n) => (n === 1 ? base : numberedName(base, n))),
        );
      }
    }

    fingerprints = new Map(trial.models.map((model) => [model, modelFingerprint(model)]));
    clashing = trial.models
      .filter((model) => {
        const owner = registry.get(model.name);
        return owner !== undefined && !sharesName(owner, model, fingerprints.get(model)!, options);
      })
      .map((model) => model.name)
      .sort();
  }

  return { ...trial, fingerprints, clashing: [], type, settledStem };
}

/** Rename, in place, every inline enum under `ref` whose name was built from `oldPrefix` so it is built from `newPrefix`. */
function rewriteEnumPrefix(ref: TypeRef, oldPrefix: string, newPrefix: string): void {
  walkTypeRef(ref, {
    enum: (r) => {
      if (r.values && r.name.startsWith(oldPrefix))
        (r as { name: string }).name = newPrefix + r.name.slice(oldPrefix.length);
    },
  });
}

/**
 * The names of the component models `type` and the fields of `models`
 * reference: every `ModelRef` that `schemaToTypeRef` built from a `$ref`
 * (`isComponentModelRef`, an identity mark). Only such a reference is
 * indistinguishable from an inline model's own references once the inline
 * model is renamed, so only these block a rename. A `$ref` to a component
 * enum is an `EnumRef`, which `renameTypeRefModels` leaves alone, so it is never
 * collected. One predicate for both renames — the settling pass and a
 * sibling's replay — so the two agree on which `$ref` a rename could hit.
 */
function componentModelRefTargets(type: TypeRef, models: readonly Model[]): Set<string> {
  const targets = new Set<string>();
  const collect = (ref: TypeRef): void => {
    walkTypeRef(ref, {
      model: (r) => {
        if (isComponentModelRef(r)) targets.add(r.name);
      },
    });
  };
  collect(type);
  for (const model of models) for (const ref of collectModelTypeRefs(model)) collect(ref);
  return targets;
}
