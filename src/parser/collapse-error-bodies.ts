/**
 * Collapse the models the parser materializes for inline error bodies onto a
 * handful of shared models named by shape.
 *
 * Since workos/oagen#243 every inline 4xx/5xx body is a model of its own,
 * `<Op>Error<code>` (#356), and two bodies share a model only when their
 * fingerprints agree — fields, types, every `const` and every description.
 * A document that writes its errors inline, one schema per error code, as a
 * generator such as NestJS does, declares hundreds of them: the WorkOS
 * document has 834 inline error bodies in 13 shapes, 433 of them
 * `{ message }` and 344 `{ code: <const>, message }`, and no SDK runtime
 * reads a single one of the 834 models — they reach a consumer as files,
 * barrel exports and round-trip tests only. Every emitter also writes the
 * models an operation references from `errors[].type`, so the per-operation
 * names (`ConnectionCreateError4222`, `WebhookEndpointsDeleteError404 =
 * DataIntegrationsUpsertApiKeyError404`) are what a reader of the SDK sees.
 *
 * This pass runs once the operations' models are merged and before the
 * inline-enum collectors (`parseSpec`). It reads every error site — each
 * `errors[]` entry's `type` and its secondary `contents[].type`, and the body
 * and secondary bodies of a `4XX`/`5XX` range — and takes the models only
 * those sites reach (`errorOnly`): a component schema, a model a success
 * body, parameter, header, webhook or component also reaches, and a body a
 * `components/responses` entry declares (`componentSites`) are left exactly
 * as they are. The models it takes are keyed by their shape (`ModelKeys`),
 * and a body's shape is its required fields — a body that requires none, all
 * of them (`namedFields`): each one's name, its domain name (a `fieldHints`
 * entry) and its type, a nested error-only model by its own key, and a
 * string the document pins — `const: idp_metadata_fetch_failed`, an inline
 * `enum`, a plain `string` — all as one string, so the bodies that differ
 * only in their error code, their prose or their `x-` extensions fold onto
 * one model. An optional field is not shape (#506, #516): a body gains one
 * without leaving its group, and the group's model carries every optional
 * field any member declares. The bases a body names are (#755): a body
 * written as an inline `allOf` of `$ref` members names their components as
 * its model's `bases` (`Model.bases`), and two bodies fold onto one model
 * only when they name the same ones in the same order — a nested error
 * body's read with it — so the shared model names those bases, each of its
 * fields the base every member takes it from (`Field.inheritedFrom`), and
 * is no base's that some body it stands for is not: `allOf: [{ $ref:
 * PetError }, { properties: { code } }]` and a plain `{ message, code? }`
 * are two models, where they were one `ErrorBody` that no emitter could
 * write as a `PetError`. Nor is `deprecated` — the body's own or a
 * field's — shape (#441, #629): a body's name never depends on a flag, as
 * an inline copy's never depends on its own (`flagAdmits`), so a flag flip
 * moves no body; the shared model, and each of its fields, is deprecated
 * only when every member that carries it is, and a deprecated member, or
 * a member's deprecated field, folds onto a live one with a warning naming
 * each side (`sharedModelDeprecated`, `sharedDeprecated`), since the model
 * is a body's only carrier for the flag and the field its own. A field's
 * other flags, default and limits are not shape either, and the shared
 * model keeps them where every member agrees — the limits at every level
 * of the field's type, an array's items, a map's values and a union's
 * variants each kept or dropped on their own (#611) — as it keeps a
 * description; an optional field's domain name is kept when the members
 * that hint it agree, and dropped with a warning when they do not. A string
 * inside an array, union or map keeps its value in the key (`L"a"`,
 * `E["a","b"]`), since nothing combines values there, so two bodies that
 * list different codes in an array stay two models.
 *
 * Each group becomes one model, named from its shape alone (`bodyName`), so
 * that a name is a function of the shape and two shapes never ask for one
 * name (#515): `ErrorBody` for `{ message }`, `OAuthErrorBody` for the OAuth
 * error format `{ error, error_description }`, else the base plus `With` and
 * a token per further required field. The fields a family implies — a
 * `message`, or `error` and `error_description` in the OAuth format — and
 * the field a value-named group pins are left out of the name only while
 * they are plain strings (no `null`, no format, no domain name); otherwise
 * their token is spelled like any other (`ErrorBodyWithNullableMessage`,
 * `OAuthErrorBodyWithErrorInteger`, `GoneErrorBodyWithNullableCode`). A
 * body that has no required `message` says so
 * (`ErrorBodyWithCodeWithoutMessage` for `{ code }`). A field's token is its
 * name in PascalCase, qualified by what its type adds so that two shapes
 * with the same field names still read apart: `Nullable` leads a field that
 * admits `null` (`NullableMessage`), a scalar that is not a plain string
 * follows the name (`CodeInteger`, `CreatedAtDateTime`), a non-string
 * `const` or inline `enum` spells its values (`Status404`, `OkTrue`,
 * `Status404Or410`; behind `No` after a name ending in a digit), a domain
 * name follows it after `As` (`MessageAsDetail`), an array of plain values
 * ends in `List` (`MessageList`), a union joins its variants with `Or`
 * (`MessageOrMessageList`), and a nested error body is prefixed with the
 * tokens of every required field of its own, the ones the parent also has
 * included (`ErrorBodyWithCodeFieldErrors` for
 * `{ message, errors: [{ code, field }] }`, `ErrorBodyWithCodeMessageErrors`
 * for items `{ code, message }`). A body that requires no
 * field is named from every field it has, under `Optional`, so it never
 * takes a required shape's name (`OptionalErrorBody` for `{ message? }`,
 * `OptionalErrorBodyWithCode` for `{ code?, message? }`). A group whose
 * members all pin one required string field to one value is named from that
 * value instead (`RateLimitExceededErrorBody`, `InvalidGrantOAuthErrorBody`;
 * the field's name follows the value unless it is `code` or `error`), plus
 * `With` and the tokens of any further fields, a nested body's fields left
 * out (`OrganizationSelectionRequiredErrorBodyWithOrganizations`). A model
 * only another error body reaches is named from its parent and field
 * (`OrganizationSelectionRequiredErrorBodyWithOrganization`, singular for an
 * array item), plus its own fields when the field is optional in the parent,
 * whose name then says nothing of it (`ErrorBodyDetailWithReason` for
 * `{ message, detail?: { reason } }`). `ErrorBody` rather than
 * `ErrorResponse` because an emitter may already spend that name on a
 * component called `Error` (Go does).
 *
 * The pass never numbers a name. A shared name a component schema of that
 * shape already holds is that component for every member it can stand for
 * (`componentAccepts`) — one that is live (a deprecated component takes no
 * body, as it takes no inline copy anywhere else, #441, #629), that
 * declares every field the member has, required or optional as the member
 * has it, and deprecates none of them, whichever flag the member gives the
 * field (#671: the component's flags decide alone, so a body's own flip
 * never moves it on or off the component; a live field takes a deprecated
 * one, with a warning, as the live model takes a deprecated body), of its
 * type and domain name, no stricter in its limits at any level of a field's
 * type (an array's items, a map's values, a union's variants; #611), and
 * admitting every value the member pins:
 * those members fold onto it, and a member it cannot stand for is left as
 * it is, with a warning that prints that member's shape, so a body that
 * gains a field the component lacks moves alone. A name anything else holds
 * — a component of another shape, an enum, a shared body whose shape
 * differs in what no name can spell (a value pinned inside an array, a
 * discriminator mapping, the component or named enum a field references,
 * the bases a body names, a field named like another field's qualifier, a
 * pinned value that spells a family prefix) — leaves the group's models
 * exactly as the parser
 * materialized them, with every error-only model they reach or are reached
 * from, and says so in a warning that prints both shapes with their types;
 * the fold then runs again without them, since a freed name may now suit
 * another group. One group is not left, and gets no warning (#778, #792):
 * one that differs from the group of inline bodies holding its name only
 * in the components the bodies extend — the two name bases at the same
 * places, themselves and in every error body nested under them, and not
 * the same components at every one of those places
 * (`ModelKeys.differInComponentsAlone`). `allOf: [{ $ref: ValidationError
 * }, { properties: { code } }]` beside `allOf: [{ $ref: PetError }, {
 * properties: { code } }]` are two shapes the document means, and the
 * warning's remedy — `give the two the same shape, or rename one` — fits
 * neither, since the two are not to be one shape and neither has a name
 * to change. Each is still one shape, and folds. `ErrorBody` is the body
 * on `PetError`. The bodies on `ValidationError` share one model too,
 * under the name that says what they extend: `ErrorBodyOnValidationError`
 * (`extendingClause`). The clause is `On` and the components the bodies
 * extend, joined by `And`: their own bases in order, then those of the
 * error bodies nested under them (`ModelKeys.extended`). It follows the
 * stem of the name: `ErrorBodyOnValidationErrorWithCode`,
 * `ErrorBodyOnPetErrorAndRetryable`, `PetErrorErrorBodyOnValidationError`
 * for bodies that pin `code: pet_error`, and
 * `ErrorBodyDetailOnRetryableWithCodeRetryAfterInteger` for a nested
 * body. The group
 * whose key sorts first keeps the plain name; each other group spells its
 * own components, a group of one body included, so a second body on a
 * component renames no model. These names are given after every name
 * read from fields and values, and no name an enum asks for is given to
 * one (`enumNamesToCome`), so no model and no enum loses a name to one.
 * A spelled name that anything holds — a component schema, an enum,
 * another body's name — leaves the group as the parser built it, in
 * silence, as the fold left every such group until #792. The error
 * bodies under a group named this way are named from it as under any
 * group (`ErrorBodyOnValidationErrorDetail`), and are told as under any
 * group where something holds their name. One of a shape the document
 * has elsewhere folds with the bodies of that shape. So each of these
 * bodies is in the group
 * of its shape again, and that group is read from all its bodies: its
 * optional fields, its enums' values, and its name where the name reads
 * pinned values. The warning stays where the two
 * differ in anything else; where they differ in something their author
 * may not have meant — a body that names a base where the other names
 * none, and two that name the same components at every place in another
 * order; and where a component schema holds the name, whatever it
 * extends, since a component can be renamed. A name a model component
 * and an enum component both hold
 * — the document's own clash, two keys that resolve to one name (`Size: {
 * type: 'object', properties }` beside `Sizes: { type: 'string', enum }`,
 * both `Size`; #668), which `extractSchemas` keeps both of, since each
 * `$ref` is typed as the component its key names, and reports (`[oagen]
 * Warning: Component schemas "Size" (a model) and "Sizes" (an enum) both
 * resolve to "Size" — keeping both, each $ref typed as the component it
 * names; a schemaNameTransform can give one a name of its own`), and which
 * a `schemaNameTransform` returning another name for one of the keys (its
 * `originalName`) parts — is the model
 * component's to a shared body, which folds onto it or is left, and is told
 * of it, exactly as with no enum of the name (the warning named the enum,
 * `which enum "ErrorBodyWithCode" already holds`, where the body had been
 * measured against the component), and the enum component's to a shared
 * enum. The groups are ordered by shape, never by operation: a body that
 * names no base before one that names some, itself or in an error body
 * nested under it (#755), then fewer named fields first, a shape whose
 * name is its field names alone before one a qualifier spelled
 * (`qualified`), then the key, so the same shape keeps a contested name
 * whichever operation declared it, adding `{ message, code: integer }`
 * beside `{ message, code_integer }` (both `ErrorBodyWithCodeInteger`)
 * leaves the latter's model as it is, and adding a body that extends a
 * component beside plain ones of its fields leaves `ErrorBody` theirs: the
 * one that names `PetError` keeps the model the parser gave it
 * (`GetPetError400`), with its base, and the warning prints it as `extends
 * PetError { message: string, code?: string }`. A component schema that
 * holds the shared name takes a body that names bases only where it names
 * the same ones in the same order (`ModelKeys.holds`); a body that names
 * none folds onto it as it always did, whatever the component is built on.
 *
 * A string field a group pins to two or more values becomes an enum shared by
 * every error body that has a field of that name — `ErrorBodyCode` for
 * `code`, `ErrorBodyError` for an OAuth `error` — holding every value any
 * error body pins that field to, which the collectors lift as they lift any
 * inline enum (an emitter's enums admit an unlisted value, and the field's
 * prose says more may come). An enum of that name the document already holds
 * is shared when the members agree; when they do not, or a model holds the
 * name, the fields stay plain strings, with a warning. One value every
 * member pins stays that literal, and a lone pinned value beside free
 * strings widens to `string`. An optional field the members type
 * differently is the union of the types they wrote.
 *
 * Documentation is not shape, and is settled by agreement at both levels
 * (#666). The shared model's own `description`, `externalDocs` and
 * extensions are the bodies' schemas' — what each body's model carried
 * until here, an `allOf` body's wrapper layer's included — each of the
 * three kept, on its own, when every member wrote the same one and absent
 * otherwise: a member that wrote none disagrees with one that wrote some,
 * and a model that folds a single body keeps that body's. A nested error
 * body is documented the same way, by its own members. A field's
 * description, link and extensions survive only when every member that has
 * the field wrote the same one, whatever the fold made of its type, and
 * its example only while that type is still the members' own. A component
 * that takes the bodies (`componentAccepts`) keeps its own text and link,
 * or none, and takes nothing of theirs. The response's own `description`
 * stays on the `errors[]` entry, where it always was.
 *
 * Every other inline enum a shared body's field lists — an integer or
 * number `enum`, a string `enum` under array items or map values or in a
 * union, through a nullable wrapper, on a nested body — is named from the
 * field and its values, never from the operation whose body happened to
 * sort first (#612): `ErrorBody<Field><Values>`, the values spelled as the
 * model's token spells them (`ErrorBodyStatus404Or410` for
 * `status: { type: integer, enum: [404, 410] }`, `ErrorBodyCodesAOrB` for
 * `codes: [{ enum: ['a', 'b'] }]`), one enum shared by every shared body
 * whose field of that name lists those values, and by a field that spells
 * alike and lists them (`errorCode` beside `error_code`). The name depends
 * on the field and its values alone, never on what else the document
 * declares, so adding, removing or renaming an operation moves no enum. A
 * name an enum of the same members already holds is shared; one anything
 * else holds leaves the bodies that list the set as they are, with a
 * warning, as a taken model name does.
 *
 * The references are rewritten in place, so the `contents` entry that shared
 * its `type` with the entry's `type` keeps sharing it. A `oneOf` of variants
 * that fold onto one model is no longer a union: duplicate variants are
 * dropped and a lone survivor replaces the union. The models the pass folds
 * are removed; the shared ones join the list.
 *
 * `collapseErrorBodies: false` on `ParseOptions` keeps the per-operation
 * models for a consumer that names them.
 */
import type {
  Constraints,
  Enum,
  EnumRef,
  EnumValue,
  Field,
  Model,
  Service,
  TypeRef,
  UnionType,
  Webhook,
} from '../ir/types.js';
import {
  collectModelRefs,
  collectModelTypeRefs,
  collectOperationTypeRefs,
  collectWebhookTypeRefs,
  renameTypeRefModels,
  mapArrayChildren,
  sameArrayPrefix,
  typeRefConstraints,
  walkTypeRef,
} from '../ir/types.js';
import { numberedName, singularizeTrailingWord, toPascalCase } from '../utils/naming.js';
import { sameEnumShape } from './enum-members.js';
import { isErrorStatusRange } from './responses.js';
import { combineConstraints } from './schemas.js';

/** The stem every shared error body is named from: `ErrorBody`, `ErrorBodyWithCode`, and the enums `ErrorBodyCode`, `ErrorBodyError`. */
export const ERROR_BODY_BASE = 'ErrorBody';

/** The prefix of the family a body that requires no field is named in: `OptionalErrorBody` for `{ message? }` (#515). */
const OPTIONAL_PREFIX = 'Optional';

/** The clause ending the name of a body that has no required `message`: `ErrorBodyWithCodeWithoutMessage` for `{ code }` (#515). */
const WITHOUT_MESSAGE = 'WithoutMessage';

export interface CollapseErrorBodiesInput {
  services: Service[];
  webhooks?: readonly Webhook[];
  models: Model[];
}

export interface CollapseErrorBodiesOptions {
  /** The document's component schema names (after `schemaNameTransform`): never folded, and whatever they reach stays. */
  componentNames: ReadonlySet<string>;
  /**
   * Type references a `components/responses` entry wrote
   * (`OperationExtractionResult.componentSites`): the component's body is
   * the component's, named after it, and is left alone.
   */
  componentSites?: ReadonlySet<TypeRef>;
  /**
   * The document's enums and every enum lifted before the pass. No shared
   * model takes one of their names (bodies whose shared name an `ErrorBody`
   * enum a component's `body` field minted would take are left as they
   * are), and a shared enum takes the name of one of them only when the
   * members agree, sharing it as the collectors share any inline enum.
   */
  enums?: readonly Enum[];
}

/**
 * Where an error body's type is read and written back: an `errors[]` entry's
 * `type`, each of its `contents[].type`, and the same two on a `4XX`/`5XX`
 * range. Held as accessors so a union a fold turns into one reference can be
 * replaced at every site that held the union object.
 */
interface ErrorSlot {
  get(): TypeRef | undefined;
  set(type: TypeRef): void;
}

/** What a group's members pin a string field to: every `const` or inline `enum` value, and whether any member leaves it a plain string. */
interface PinnedValues {
  values: Set<string>;
  open: boolean;
}

/**
 * Fold the error-only models of `input.models` onto shared, shape-named
 * models; rewrite every error site of `input.services` to reference them;
 * and return the model list with the folded models removed and the shared
 * ones appended. The services are mutated in place; `input.models` is not.
 */
export function collapseErrorBodies(input: CollapseErrorBodiesInput, options: CollapseErrorBodiesOptions): Model[] {
  const operations = input.services.flatMap((service) => service.operations);
  const componentSites = options.componentSites ?? new Set<TypeRef>();
  const slots = errorSlots(operations).filter((slot) => {
    const type = slot.get();
    return type !== undefined && !componentSites.has(type);
  });
  if (slots.length === 0) return input.models;

  const byName = new Map(input.models.map((model) => [model.name, model]));
  const slotTypes = new Set(slots.map((slot) => slot.get()!));

  // Everything a non-error site reaches is kept: the components and what
  // they reach, every parameter, request body, success, default and
  // non-error range body, every header (an error's headers included — a
  // header is not a body), every webhook, and every component response site.
  const keepRoots: string[] = [...options.componentNames];
  for (const op of operations) {
    for (const ref of collectOperationTypeRefs(op)) if (!slotTypes.has(ref)) keepRoots.push(...collectModelRefs(ref));
  }
  for (const webhook of input.webhooks ?? []) {
    for (const ref of collectWebhookTypeRefs(webhook)) keepRoots.push(...collectModelRefs(ref));
  }
  for (const ref of componentSites) keepRoots.push(...collectModelRefs(ref));
  const kept = closure(keepRoots, byName);

  const errorRoots = [...slotTypes].flatMap((type) => collectModelRefs(type));
  const errorOnly = new Set(
    [...closure(errorRoots, byName)].filter(
      (name) => !kept.has(name) && !options.componentNames.has(name) && byName.has(name),
    ),
  );
  if (errorOnly.size === 0) return input.models;

  // A group whose shared name something of another shape already holds is
  // left as it is, with every error-only model it reaches or is reached
  // from, and the fold is retried without them: a name that group had taken
  // may suit another.
  let candidates: ReadonlySet<string> = errorOnly;
  for (;;) {
    const outcome = fold(candidates, { input, options, byName, slots, errorRoots });
    if (outcome.frozen.size === 0) return outcome.models;
    candidates = new Set([...candidates].filter((name) => !outcome.frozen.has(name)));
    if (candidates.size === 0) return input.models;
  }
}

interface FoldContext {
  input: CollapseErrorBodiesInput;
  options: CollapseErrorBodiesOptions;
  byName: ReadonlyMap<string, Model>;
  slots: readonly ErrorSlot[];
  /** The model names every error site references directly. */
  errorRoots: readonly string[];
}

/** What a name reads of the models around a body: which are error-only, and each by name. */
interface NamingContext {
  errorOnly: ReadonlySet<string>;
  byName: ReadonlyMap<string, Model>;
}

/**
 * A group's name, read from its shape (`bodyName`, `nestedName`). With no
 * argument it is the name the fields and values give. With a clause
 * (`extendingClause`) it is that name with the clause after its stem:
 * `ErrorBodyWithCode`, and `ErrorBodyOnValidationErrorWithCode` (#792).
 */
type Named = (on?: string) => string;

/**
 * How a name says the components the bodies of a group extend
 * (`ModelKeys.extended`): `On`, then each component's name, joined by
 * `And`. `OnValidationError` for `[ValidationError]`, and
 * `OnPetErrorAndRetryable` for `[PetError, Retryable]`. The clause follows
 * the stem of the name, before `With` (`Named`). A name read from fields
 * has `With`, `Without`, `Empty` or nothing after its stem, so no field
 * spells the clause there.
 */
function extendingClause(components: readonly string[]): string {
  return components.length === 0 ? '' : `On${components.join('And')}`;
}

/**
 * One attempt at folding the error-only models `errorOnly`: the model list
 * with every group folded, or — when a shared name is taken by something of
 * another shape, or an inline enum's name by anything else (#612) — the
 * names of the models to leave as they are, so the caller can try again
 * without them. Every group left is announced with what holds its name
 * and a remedy (`leave`, `leaveEnum`). One group is not announced (#778):
 * a group of inline bodies whose name another such group holds, the two
 * differing only in the components they extend
 * (`ModelKeys.differInComponentsAlone`). No edit the warning asks for is
 * one its author means to make. Such a group is not left either (#792).
 * It is still one shape, so it folds, under the name that says what its
 * bodies extend (`extendingClause`). `createPet` and `deletePet` answer
 * `400` with `allOf: [{ $ref: ValidationError }, { properties: { code }
 * }]`, and `createPet` answers `422` with `allOf: [{ $ref: PetError }, {
 * properties: { code } }]`. The document parses without a warning. The
 * `422` body is `ErrorBody` with `bases: [PetError]`. The two `400`
 * bodies are one `ErrorBodyOnValidationError` with `bases:
 * [ValidationError]`, where each kept the model the parser gave it
 * (`CreatePetError400`, `DeletePetError400`).
 *
 * The names are given in this order. First each group asks for the name
 * its fields and values give, or the name its parent and field give
 * (`claim`). A group whose name bodies on other components hold waits.
 * Then each group that waits takes its name with the clause, when that
 * name is free and no enum asks for it (`enumNamesToCome`), and the error
 * bodies under it are named from it. Last the enums take their names. So
 * a name that spells components never takes a name that a body or an enum
 * has without it. A group whose spelled name is not free is left as the
 * parser built it, and nothing is said: it differs from the group that
 * holds its plain name in the components alone (#778), and the fold left
 * every such group so before it gave these names. A group under one is a
 * group as any other: where something holds its name, it is told
 * (`leave`), or it folds onto a component of its shape.
 */
function fold(
  errorOnly: ReadonlySet<string>,
  { input, options, byName, slots, errorRoots }: FoldContext,
): { models: Model[]; frozen: ReadonlySet<string> } {
  const naming: NamingContext = { errorOnly, byName };
  // Group by shape, each group's members in name order.
  const keys = new ModelKeys(errorOnly, byName);
  const groups = new Map<string, Model[]>();
  for (const name of [...errorOnly].sort()) {
    const key = keys.of(name);
    const group = groups.get(key);
    if (group) group.push(byName.get(name)!);
    else groups.set(key, [byName.get(name)!]);
  }
  // Groups are ordered by shape, never by the operations that produced them:
  // fewer named fields first, then a shape whose name is its field names
  // alone before one a qualifier spelled, then the key, so when two shapes
  // ask for one name the same one keeps it whichever operation declared it,
  // renaming an operation moves no model name, and a field named like
  // another field's qualifier (`code_integer` beside `code: integer`, both
  // `ErrorBodyWithCodeInteger`) keeps its model when the qualified shape is
  // added.
  // Whether a group's bodies name a base, themselves or in an error body
  // nested under them, which the key reads as their own (`ModelKeys`).
  const extending = new Map<string, boolean>();
  for (const [key, [representative]] of groups) {
    const reached = [...closure([representative.name], byName)].filter((name) => errorOnly.has(name));
    extending.set(
      key,
      reached.some((name) => basesOf(byName.get(name)!).length > 0),
    );
  }
  const orderedGroups = [...groups.entries()].sort(([keyA, a], [keyB, b]) => {
    // A body that names no base before one that names some (#755): the
    // name says nothing of a base, so the two ask for one name, and adding
    // a body that extends a component moves no other body's model.
    const based = Number(extending.get(keyA)) - Number(extending.get(keyB));
    if (based !== 0) return based;
    const fields = namedFields(a[0]).length - namedFields(b[0]).length;
    if (fields !== 0) return fields;
    const plain = Number(qualified(a[0], naming)) - Number(qualified(b[0], naming));
    return plain !== 0 ? plain : keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  });
  const pinnedByKey = new Map<string, Map<string, PinnedValues>>();
  for (const [key, members] of orderedGroups) pinnedByKey.set(key, pinnedValues(members));

  // The values every error body pins a field of one name to, across every
  // group: the members of the shared enum that field becomes.
  const enumValuesByField = new Map<string, Set<string>>();
  for (const pinned of pinnedByKey.values()) {
    for (const [field, { values }] of pinned) {
      const all = enumValuesByField.get(field) ?? new Set<string>();
      for (const value of values) all.add(value);
      enumValuesByField.set(field, all);
    }
  }

  // Name the groups: the ones an error site references directly first, from
  // their pinned value or their fields; then the ones only another error
  // body reaches, from their parent and field.
  const topLevel = new Set(errorRoots.filter((name) => errorOnly.has(name)));
  const existingEnums = options.enums ?? [];
  // Who holds each name a shared model or enum might take.
  const holders = new Map<string, string>();
  for (const model of input.models) if (!errorOnly.has(model.name)) holders.set(model.name, `model "${model.name}"`);
  // A component holder prints its shape, as a shared-body holder does, so
  // the warning says what differs — a field flagged on one side alone
  // included (#629).
  // A name a model component and an enum component both hold — the
  // document's own clash: two keys that resolve to one name, which
  // `extractSchemas` keeps both of and reports (#668) — is the model's to a
  // shared body, which is measured against that model below, and the
  // enum's to a shared enum: `holders` names the enum, as for any enum's
  // name, and `modelHolders` the component a body is told it met.
  const modelHolders = new Map<string, string>();
  // A component is told with the bases it names only to a body that names
  // some (`based`; #755): they are then part of what tells the two apart.
  const componentHolder = (name: string, based = false): string => {
    const component = byName.get(name);
    const shape = component === undefined ? '' : ` ${shapeOf(component, based)}`;
    return `${component?.deprecated ? 'deprecated ' : ''}component schema "${name}"${shape}`;
  };
  for (const name of options.componentNames) {
    const holder = componentHolder(name);
    holders.set(name, holder);
    if (byName.has(name)) modelHolders.set(name, holder);
  }
  for (const e of existingEnums) holders.set(e.name, `enum "${e.name}"`);
  const canonical = new Map<string, string>(); // group key → shared name
  const takers = new Map<string, Model>(); // shared name → the first member of the group that took it
  const absorbed = new Set<string>(); // group keys folded onto a component of their shape
  const seeds = new Set<string>(); // the models of the groups left as they are
  // The groups whose name bodies on other components hold (`claim`), each
  // with the name it asked for, until every other name is taken (#792).
  const waiting: Array<{ named: Named; key: string; members: readonly Model[] }> = [];
  const asked = new Set<string>(); // the keys of the groups that wait, or waited, for such a name
  // The names the enums ask for further down, while the names that spell
  // components are given: those names come after every other one, an
  // enum's included (#792). Empty until then.
  let reserved: ReadonlySet<string> = new Set();
  // The deprecated bodies, and the deprecated fields, a live component
  // took, announced once the fold is known to be kept: a name a group
  // cannot take — a model's, or an inline enum's (#612) — makes the pass
  // run again (`frozen`), and the same bodies fold again then.
  const deprecatedFolds: Array<{ name: string; field?: string; deprecated: string[] }> = [];
  // Mark `left` as the models of a group left as it is: the caller runs
  // the fold again without them.
  const setAside = (left: readonly Model[]): void => {
    for (const member of left) seeds.add(member.name);
  };
  // The same, said: how a warning names the models it leaves.
  const leaving = (left: readonly Model[]): string => {
    setAside(left);
    const list = left.map((member) => `"${member.name}"`).join(', ');
    return left.length === 1 ? `model ${list} as it is` : `models ${list} as they are`;
  };
  // Leave a group whose shared name `holder` holds, and say so, with what
  // would take its bodies. Every group the fold leaves is told this way
  // but one, which is set aside without a word (#778, #792): a group whose
  // difference from its holder is the components the two extend, when the
  // name that spells its components is not free.
  const leave = (
    name: string,
    holder: string,
    left: readonly Model[],
    remedy = 'give the two the same shape, or rename one',
  ): void => {
    console.warn(
      `[oagen] Warning: The shared error body ${shapeOf(left[0])} would be named "${name}", which ${holder} already holds — keeping ${leaving(left)}; ${remedy}`,
    );
  };
  // An inline enum whose name is taken leaves its bodies the same way (#612).
  const leaveEnum = (field: string, name: string, holder: string, left: readonly Model[]): void => {
    console.warn(
      `[oagen] Warning: The inline enum the shared error body ${shapeOf(left[0])} lists for "${field}" would be named "${name}", which ${holder} already holds — keeping ${leaving(left)}; rename one`,
    );
  };
  // Give the group `key` the free name `name`.
  const take = (name: string, key: string, members: readonly Model[]): void => {
    holders.set(name, `the shared error body "${name}" ${shapeOf(members[0])}`);
    takers.set(name, members[0]);
    canonical.set(key, name);
  };
  const claim = (named: Named, key: string, members: readonly Model[]): void => {
    const name = named();
    // A name under a group that spells its components (#792) is also held
    // when an enum asks for it further down (`reserved`).
    const taken = holders.get(name) ?? (reserved.has(name) ? `the shared enum "${name}"` : undefined);
    if (taken === undefined) {
      take(name, key, members);
      return;
    }
    // Two groups of inline bodies that differ only in the components they
    // extend (`ModelKeys.differInComponentsAlone`) are two shapes the
    // document means, not a clash its author can resolve: neither remedy
    // applies, since the two are not to be given one shape and neither has
    // a name to change. So nothing is said (#778), and the group is still
    // one shape that folds (#792): it waits, and takes the name that spells
    // its components once every other group has its name (below). A
    // component that holds the name is told further down, whatever it
    // extends: a component has a name to change, and `takers` holds no
    // component.
    const taker = takers.get(name);
    const apart = taker !== undefined && keys.differInComponentsAlone(taker.name, members[0].name);
    // A body is told of the model component it is measured against, where
    // an enum component holds the name as well (`modelHolders`), with the
    // bases the component names when the body names some.
    const holder = modelHolders.has(name) ? componentHolder(name, basesOf(members[0]).length > 0) : taken;
    // A component schema of this shape is the shared body of every member
    // it can stand for; a member it cannot — one with a field, a domain
    // name, a limit or a pinned value the component does not admit, one
    // that carries a field the component deprecates, whichever flag the
    // member gives it (#671), or any member when the component is
    // deprecated — is left as it is, alone, with its own shape in the
    // warning, and the fold runs again with the rest (#506, #629). A
    // model of another shape takes none of the members.
    const component = byName.get(name);
    if (component && !errorOnly.has(name)) {
      const sameKey = keys.holds(name, members[0]);
      const left = sameKey ? members.filter((member) => !componentAccepts(component, member, keys)) : members;
      if (left.length === 0) {
        // A deprecated body a live component takes, and a deprecated field
        // a live field of the component takes, are announced, as a
        // deprecated inline copy a live component admits is (#441, #629):
        // the flag has no carrier once the body folds.
        const deprecated = members.filter((member) => member.deprecated).map((member) => member.name);
        if (deprecated.length > 0) deprecatedFolds.push({ name, deprecated });
        for (const field of component.fields) {
          if (field.deprecated) continue;
          const flagged = members
            .filter((member) => member.fields.some((own) => own.name === field.name && own.deprecated))
            .map((member) => member.name);
          if (flagged.length > 0) deprecatedFolds.push({ name, field: field.name, deprecated: flagged });
        }
        canonical.set(key, name);
        absorbed.add(key);
        return;
      }
      // The members left are told everything that keeps them off the
      // model, each with its remedy (`remediesFor`), so that following a
      // warning to the end takes its bodies: a member a deprecated field
      // keeps off may print the model's very shape, and one that differs
      // in shape may carry such a field too (#671). The members the same
      // kinds of reason keep off share one warning, which names every
      // field and limit among them.
      const told = new Map<string, { left: Model[]; why: Refusal }>();
      for (const member of left) {
        const why = refusalOf(component, member, keys, sameKey);
        const kinds = [why.shape, why.limits.length > 0, why.deprecated, why.deprecates.length > 0].join();
        const alike = told.get(kinds);
        if (alike === undefined) {
          told.set(kinds, { left: [member], why });
          continue;
        }
        alike.left.push(member);
        alike.why.limits = [...new Set([...alike.why.limits, ...why.limits])].sort();
        alike.why.deprecates = [...new Set([...alike.why.deprecates, ...why.deprecates])].sort();
      }
      for (const { left: alike, why } of told.values()) leave(name, holder, alike, remediesFor(name, why));
      return;
    }
    if (apart) {
      waiting.push({ named, key, members });
      asked.add(key);
      return;
    }
    leave(name, holder, members);
  };
  const frozenOut = (members: readonly Model[]): boolean => members.some((member) => seeds.has(member.name));
  // The name a group's own fields and pinned values give it (`bodyName`).
  const ownName =
    (key: string, members: readonly Model[]): Named =>
    (on) =>
      bodyName(members[0], pinnedByKey.get(key)!, naming, on);
  // Whether every one of `members` stands under a group that waits for its
  // name. Such a group is named once that group is: from it (`nestedName`),
  // or from its own fields. A group with a body elsewhere is named now, as
  // it always was, so it keeps the name its fields give.
  const underWaiting = (members: readonly Model[]): boolean => {
    if (waiting.length === 0) return false;
    const reached = closure(
      waiting.flatMap((group) => group.members.map((member) => member.name)),
      byName,
    );
    return members.every((member) => reached.has(member.name));
  };
  for (const [key, members] of orderedGroups) {
    if (!members.some((member) => topLevel.has(member.name))) continue;
    claim(ownName(key, members), key, members);
  }
  // Every (parent, field) that reaches a nested error-only model, read on
  // the models before the fold.
  const parentsOf = new Map<string, Array<{ parent: Model; field: Field }>>();
  for (const name of errorOnly) {
    const model = byName.get(name)!;
    for (const field of model.fields) {
      for (const child of collectModelRefs(field.type)) {
        if (!errorOnly.has(child) || child === name) continue;
        const list = parentsOf.get(child) ?? [];
        list.push({ parent: model, field });
        parentsOf.set(child, list);
      }
    }
  }
  // Name each group a named group reaches, from that parent and field.
  const nameNested = (): void => {
    for (let progressed = true; progressed;) {
      progressed = false;
      for (const [key, members] of orderedGroups) {
        if (canonical.has(key) || asked.has(key) || frozenOut(members)) continue;
        const candidates = members
          .flatMap((member) => parentsOf.get(member.name) ?? [])
          .flatMap(({ parent, field }) => {
            const parentName = canonical.get(keys.of(parent.name));
            if (parentName === undefined) return [];
            const named: Named = (on) => nestedName(parentName, parent, field, members[0], naming, on);
            return [{ name: named(), named }];
          })
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        if (candidates.length === 0) continue;
        claim(candidates[0].named, key, members);
        progressed = true;
      }
    }
  };
  // A group nothing named reaches — only through a cycle among error bodies,
  // or through a group left as it is — is named from its own fields. One
  // whose every body stands under a group that waits for its name waits
  // with it (#792).
  const nameRest = (): void => {
    for (const [key, members] of orderedGroups) {
      if (canonical.has(key) || asked.has(key) || frozenOut(members) || underWaiting(members)) continue;
      claim(ownName(key, members), key, members);
    }
  };
  nameNested();
  nameRest();

  // Every group has the name its fields and values give, or waits. Now
  // each group that lost its name to bodies on other components takes the
  // name that says what its bodies extend (#792): `ErrorBody` is the body
  // on `PetError`, `ErrorBodyOnValidationError` the bodies on
  // `ValidationError`. These names come after every other name, so no
  // model loses its name to one. No enum does either: the names the enums
  // ask for below are held meanwhile (`reserved`). A spelled name that
  // anything holds leaves the group as the parser built it, and nothing is
  // said: the two differ in the components they extend alone (#778), and
  // the group was left so before it had such a name. The error bodies
  // under a group named this way are named from it, as under any group,
  // and are told as under any group when something holds their name. A
  // group among them that loses to bodies on other components spells its
  // own in turn.
  if (waiting.length > 0 && seeds.size === 0) {
    reserved = enumNamesToCome(orderedGroups, pinnedByKey, absorbed);
    while (waiting.length > 0 && seeds.size === 0) {
      for (const { named, key, members } of waiting.splice(0)) {
        const name = named(extendingClause(keys.extended(members[0].name)));
        if (holders.has(name) || reserved.has(name)) setAside(members);
        else take(name, key, members);
      }
      if (seeds.size > 0) break;
      nameNested();
      nameRest();
    }
  }
  if (seeds.size > 0) return { models: input.models, frozen: frozenClosure(seeds, errorOnly, byName) };

  // The shared enums, one per field name some group pins to two or more
  // values, named from the same pool as the models so neither takes the
  // other's name; a field whose enum name is taken stays a plain string —
  // said once no inline enum below leaves a body as it is, which discards
  // this attempt, as the deprecated folds are announced.
  const warnings: string[] = [];
  const enumNamesByField = new Map<string, string>();
  const widened = new Set<string>();
  for (const [key] of orderedGroups) {
    if (absorbed.has(key)) continue;
    for (const [field, { values }] of pinnedByKey.get(key)!) {
      if (values.size < 2 || enumNamesByField.has(field) || widened.has(field)) continue;
      const base = `${ERROR_BODY_BASE}${toPascalCase(field)}`;
      const members = [...(enumValuesByField.get(field) ?? values)].sort().map((value) => ({ name: value, value }));
      // An enum of that name with the same members is shared, as the
      // collectors share any inline enum.
      const shared = existingEnums.find((e) => e.name === base && sameEnumShape(e.values, members));
      if (shared) {
        enumNamesByField.set(field, shared.name);
        continue;
      }
      const holder = holders.get(base);
      if (holder === undefined) {
        holders.set(base, `the shared enum "${base}"`);
        enumNamesByField.set(field, base);
        continue;
      }
      widened.add(field);
      warnings.push(
        `[oagen] Warning: The values error bodies pin "${field}" to would be the shared enum "${base}", which ${holder} already holds — keeping those fields plain strings`,
      );
    }
  }

  // Every other inline enum a shared body's field lists is named from the
  // field and its values, never from the operation whose body sorted first
  // (#612): `ErrorBody<Field><Values>`, the values spelled as the model's
  // token spells them, so the name depends on nothing else in the document
  // and adding a body moves no enum. A name an enum of the same members
  // holds — the document's, or one claimed here by a field that spells
  // alike — is shared; one anything else holds leaves the bodies that list
  // the set as they are, like a taken model name.
  const inlineEnumNames = new Map<string, string>();
  const claimedEnums = new Map<string, EnumValue[]>();
  for (const [field, sets] of inlineEnumSets(orderedGroups, pinnedByKey, absorbed)) {
    const word = toPascalCase(field);
    for (const { values, groups } of sets.values()) {
      const name = `${ERROR_BODY_BASE}${enumValuesToken(word, values)}`;
      const members: EnumValue[] = values.map((value) => ({ name: String(value), value }));
      const existing = existingEnums.find((e) => e.name === name);
      const claimed = claimedEnums.get(name);
      const shared = existing
        ? sameEnumShape(existing.values, members)
        : claimed
          ? sameEnumShape(claimed, members)
          : !holders.has(name);
      if (!shared) {
        for (const left of groups) leaveEnum(field, name, holders.get(name)!, left);
        continue;
      }
      if (!existing && !claimed) {
        holders.set(name, `the shared enum "${name}"`);
        claimedEnums.set(name, members);
      }
      inlineEnumNames.set(inlineEnumKey(field, values), name);
    }
  }
  if (seeds.size > 0) return { models: input.models, frozen: frozenClosure(seeds, errorOnly, byName) };

  for (const { name, field, deprecated } of deprecatedFolds) {
    warnDeprecatedFold(name, field, deprecated, `component schema "${name}"`);
  }
  for (const message of warnings) console.warn(message);

  // Build the shared models.
  const renames = new Map<string, string>();
  for (const name of errorOnly) renames.set(name, canonical.get(keys.of(name))!);
  const sharedModels: Model[] = [];
  for (const [key, members] of orderedGroups) {
    if (absorbed.has(key)) continue;
    const pinned = pinnedByKey.get(key)!;
    const model = buildSharedModel(canonical.get(key)!, members, pinned, enumValuesByField, enumNamesByField, renames);
    // The inline enums the shared fields list take the names claimed above,
    // read by field and values — so the fields the string rule built are
    // left alone: its enum holds every value the bodies pin, under the
    // name it claimed, whatever an array or map under the same field
    // elsewhere lists — and the per-operation names the parser minted them
    // under go with the models the fold removes.
    for (const field of model.fields) {
      if (pinned.has(field.name)) continue;
      walkTypeRef(field.type, {
        enum: (ref) => {
          const name = ref.values && inlineEnumNames.get(inlineEnumKey(field.name, ref.values));
          if (name !== undefined) ref.name = name;
        },
      });
    }
    sharedModels.push(model);
  }

  // Rewrite every error site, then fold the unions whose variants became one.
  for (const slot of slots) renameTypeRefModels(slot.get()!, renames);
  const simplified = new Map<TypeRef, TypeRef>();
  for (const slot of slots) {
    const type = slot.get()!;
    let replacement = simplified.get(type);
    if (replacement === undefined) {
      replacement = simplifyType(type);
      simplified.set(type, replacement);
    }
    if (replacement !== type) slot.set(replacement);
  }

  return {
    models: [
      ...input.models.filter((model) => !errorOnly.has(model.name)),
      ...sharedModels.sort((a, b) => a.name.localeCompare(b.name)),
    ],
    frozen: new Set(),
  };
}

type OperationErrorSites = Pick<Service['operations'][number], 'errors' | 'rangeResponses'>;

/** Every error site of `operations` (`ErrorSlot`), in document order. */
function errorSlots(operations: readonly OperationErrorSites[]): ErrorSlot[] {
  const slots: ErrorSlot[] = [];
  const entrySlots = (entry: { type?: TypeRef; contents?: Array<{ type: TypeRef }> }): void => {
    slots.push({
      get: () => entry.type,
      set: (type) => {
        entry.type = type;
      },
    });
    for (const content of entry.contents ?? []) {
      slots.push({
        get: () => content.type,
        set: (type) => {
          content.type = type;
        },
      });
    }
  };
  for (const op of operations) {
    for (const error of op.errors) entrySlots(error);
    for (const range of op.rangeResponses ?? []) if (isErrorStatusRange(range.range)) entrySlots(range);
  }
  return slots;
}

/** Every model name reachable from `roots` through model fields and variants. */
function closure(roots: readonly string[], byName: ReadonlyMap<string, Model>): Set<string> {
  const reached = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const name = stack.pop()!;
    if (reached.has(name)) continue;
    reached.add(name);
    const model = byName.get(name);
    if (!model) continue;
    for (const ref of collectModelTypeRefs(model)) stack.push(...collectModelRefs(ref));
  }
  return reached;
}

/**
 * Every error-only model that stays with the models of the groups left as
 * they are (`seeds`): a model left as it is keeps its fields, so everything
 * it reaches stays too; and a shared parent would reference one member's
 * child and strand the others', so everything that reaches a frozen model
 * stays as well.
 */
function frozenClosure(
  seeds: ReadonlySet<string>,
  errorOnly: ReadonlySet<string>,
  byName: ReadonlyMap<string, Model>,
): Set<string> {
  const errorOnlyClosure = (roots: readonly string[]): string[] =>
    [...closure(roots, byName)].filter((name) => errorOnly.has(name));
  const frozen = new Set(errorOnlyClosure([...seeds]));
  for (let grew = true; grew;) {
    grew = false;
    for (const name of errorOnly) {
      if (frozen.has(name)) continue;
      const reached = errorOnlyClosure([name]);
      if (reached.some((other) => frozen.has(other))) {
        for (const other of reached) frozen.add(other);
        grew = true;
      }
    }
  }
  return frozen;
}

/**
 * The fields a body's key and name read: its required fields, since an
 * optional one added later must not move the body to another model (#506,
 * #516) — or, for a body that requires none, every field it has, which is
 * all there is to name it from (#515).
 */
function namedFields(model: Model): Field[] {
  const required = model.fields.filter((field) => field.required);
  return required.length > 0 ? required : model.fields;
}

const byFieldName = (a: Field, b: Field): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * How a key spells the bases a body names (`ModelKeys`): nothing for a body
 * that names none, whichever spelling reads it.
 */
type BasesSpelling = (bases: readonly string[]) => string;

/** Every base, in order: what a body folds by (`ModelKeys.of`; #755). */
const EACH_IN_ORDER: BasesSpelling = (bases) => (bases.length > 0 ? `<${JSON.stringify(bases)}` : '');

/** That the body names a base, whichever it is (`ModelKeys.differInComponentsAlone`; #778). */
const THAT_SOME: BasesSpelling = (bases) => (bases.length > 0 ? '<' : '');

/** Every base, whatever the order they are named in (`ModelKeys.differInComponentsAlone`; #778). */
const EACH_IN_ANY_ORDER: BasesSpelling = (bases) =>
  bases.length > 0 ? `<${JSON.stringify([...new Set(bases)].sort())}` : '';

/**
 * The shape of an error-only model, independent of its name, its optional
 * fields, its documentation, its flags and limits (its own `deprecated`
 * and its fields' included, #629), its `x-` extensions and the values its
 * string fields are pinned to — with the bases it names (`of`; #755).
 * Memoized per model and per spelling of the bases (`BasesSpelling`); a
 * cycle among error bodies reads as the name on the cycle.
 */
class ModelKeys {
  private readonly keys = new Map<BasesSpelling, Map<string, string>>();
  private readonly visiting = new Set<string>();
  /** The error bodies each model's key spells (`shape`), directly under the model, as the key read them. */
  private readonly nested = new Map<string, string[]>();
  /** The answers of `extended`, and the bodies it is in the middle of. */
  private readonly extensions = new Map<string, string[]>();
  private readonly extending = new Set<string>();

  constructor(
    private readonly errorOnly: ReadonlySet<string>,
    private readonly byName: ReadonlyMap<string, Model>,
  ) {}

  /**
   * The key a body folds by: its shape (`shape`) and the bases it names,
   * in order (#755) — two bodies fold onto one model only when they name
   * the same ones, so the shared model is each base exactly where every
   * body it stands for is. A body that names none has the key it always
   * had, its shape alone.
   */
  of(name: string): string {
    return this.spelled(name, EACH_IN_ORDER);
  }

  /** A body's shape (`shape`) and the bases it names, each spelled as `bases` spells them — its own, and those of every error body nested under it. */
  private spelled(name: string, bases: BasesSpelling): string {
    return `${this.shape(name, bases)}${bases(basesOf(this.byName.get(name)!))}`;
  }

  /**
   * Whether the component `name`, which holds the shared name of `member`'s
   * group, has the group's key (`claim`). A body that names bases is the
   * component only where the component names the same ones, in order
   * (#755): folded onto any other, the body would stop being its bases, or
   * become one it never named. A body that names none is read against the
   * component's shape alone, as it always was, whatever the component is
   * built on: the component's own bases are its model's, as its optional
   * fields are.
   */
  holds(name: string, member: Model): boolean {
    const key = this.of(member.name);
    return basesOf(member).length > 0 ? this.of(name) === key : this.shape(name, EACH_IN_ORDER) === key;
  }

  /**
   * Whether the bodies `a` and `b`, whose keys differ, differ only in the
   * components they extend (#778). Two things have to hold, each read on
   * the body with every error body nested under it, at any depth, as the
   * key reads the bases. The two name bases at the same places, and are
   * the same in everything else the key reads: their keys agree once a
   * base is spelled as the mere fact that one is named (`THAT_SOME`). And
   * they do not name the same components at every place: their keys
   * differ even with each place's bases in one order
   * (`EACH_IN_ANY_ORDER`). Such two are two shapes the document means,
   * which no edit their author means to make turns into one: `allOf: [{
   * $ref: ValidationError }, { properties: { code } }]` beside `allOf: [{
   * $ref: PetError }, { properties: { code } }]`; `[PetError]` beside
   * `[PetError, Retryable]`; `{ message, detail }` whose `detail` extends
   * `Retryable` beside one whose `detail` extends `Limited`. Two kinds of
   * pair differ in their bases and are not such, since either may be a
   * slip that writing the two alike mends: one that names a base at a
   * place where the other names none (a plain `{ message, code? }` beside
   * the body on `PetError`), which fails the first test, and two that
   * name the same components at every place, somewhere in another order
   * (`[PetError, Retryable]` beside `[Retryable, PetError]`), which fail
   * the second. Two that name one place's components in another order
   * and other components at another place pass both: no order makes them
   * one shape.
   */
  differInComponentsAlone(a: string, b: string): boolean {
    const alike = (bases: BasesSpelling): boolean => this.spelled(a, bases) === this.spelled(b, bases);
    return alike(THAT_SOME) && !alike(EACH_IN_ANY_ORDER);
  }

  /**
   * The components the body `name` extends, as its key holds them (`of`):
   * its own bases, in order, then those of every error body the key
   * spells under it, at any depth. The nested bodies are read in the order
   * of their keys. So the answer is the same for every body of a group,
   * whichever operation declares it and in whichever order it lists its
   * fields. `[ValidationError]` for `allOf: [{ $ref: ValidationError }, {
   * properties: { code } }]`. `[PetError, Retryable]` for a body on
   * `PetError` whose required `detail` extends `Retryable`. A cycle among
   * error bodies ends at the body on the cycle. This is what a name spells
   * for a group that loses its name to bodies on other components
   * (`extendingClause`; #792).
   */
  extended(name: string): string[] {
    const known = this.extensions.get(name);
    if (known !== undefined) return known;
    if (this.extending.has(name)) return [];
    this.extending.add(name);
    // The key records the error bodies it spells under the model (`shape`).
    this.of(name);
    const under = [...(this.nested.get(name) ?? [])]
      .map((child) => ({ child, key: this.of(child) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const components = [...basesOf(this.byName.get(name)!), ...under.flatMap(({ child }) => this.extended(child))];
    this.extending.delete(name);
    this.extensions.set(name, components);
    return components;
  }

  /**
   * A model's key apart from the bases it names itself (`spelled`); those
   * of an error body nested under it are spelled as `bases` spells them.
   * The error bodies the key spells directly under the model are recorded
   * (`nested`), so that `extended` reads the places the key reads.
   */
  private shape(name: string, bases: BasesSpelling): string {
    let keys = this.keys.get(bases);
    if (keys === undefined) this.keys.set(bases, (keys = new Map()));
    const cached = keys.get(name);
    if (cached !== undefined) return cached;
    if (this.visiting.has(name)) return `cycle:${name}`;
    this.visiting.add(name);
    const model = this.byName.get(name)!;
    const nested: string[] = [];
    // Each named field's name, requiredness, domain name and type: exactly
    // what `bodyName` spells, so two keys never ask for one name (#515).
    const fields = namedFields(model)
      .map(
        (field) =>
          `${field.name}${field.required ? '!' : '?'}${field.domainName === undefined ? '' : `~${field.domainName}`}=${this.type(field.type, true, bases, nested)}`,
      )
      .sort()
      .join('|');
    const own = stableJson({
      typeParams: model.typeParams,
      compositionKind: model.compositionKind,
      variants: model.variants?.map((variant) => this.type(variant, false, bases, nested)).sort(),
      discriminator: model.discriminator && this.discriminator(model.discriminator, bases, nested),
    });
    const key = `${fields}#${own}`;
    this.visiting.delete(name);
    keys.set(name, key);
    this.nested.set(name, nested);
    return key;
  }

  /**
   * A type's structure. A field's own type (`direct`, through a nullable
   * wrapper) reads every way the document pins or frees a string as one `S`,
   * since `sharedFieldType` reads those values across the group; a string
   * inside an array, union or map keeps its value in the key (`L"a"`,
   * `E["a","b"]`), since nothing combines values there, so two bodies that
   * list different codes in an array stay two models. An inline enum's
   * values are read sorted (`sortedEnumValues`), as the name spells them,
   * so reordering its entries moves no body. A nested error body's bases
   * are spelled as `bases` spells them: in order, unless
   * `differInComponentsAlone` asks. Each nested error body the type
   * spells is added to `nested`, when the caller gives one (`shape`).
   */
  type(type: TypeRef, direct: boolean, bases: BasesSpelling = EACH_IN_ORDER, nested?: string[]): string {
    switch (type.kind) {
      case 'literal':
        return direct && typeof type.value === 'string' ? 'S' : `L${JSON.stringify(type.value)}`;
      case 'enum':
        if (direct && isStringValuedInlineEnum(type)) return 'S';
        return type.values ? `E${JSON.stringify(sortedEnumValues(type.values))}` : `E:${type.name}`;
      case 'primitive':
        return direct && type.type === 'string' && !type.format ? 'S' : `P:${type.type}:${type.format ?? ''}`;
      case 'model':
        return this.reference(type.name, bases, nested);
      case 'array':
        if (type.prefixItems) {
          const child = (item: TypeRef) => this.type(item, false, bases, nested);
          return JSON.stringify(['tuple', type.prefixItems.map(child), type.closed || child(type.items)]);
        }
        return `A[${this.type(type.items, false, bases, nested)}]`;
      case 'nullable':
        return `N(${this.type(type.inner, direct, bases, nested)})`;
      case 'union': {
        const variants = type.variants.map((variant) => this.type(variant, false, bases, nested)).sort();
        const discriminator = type.discriminator ? this.discriminator(type.discriminator, bases, nested) : '';
        return `U${type.compositionKind ?? ''}${discriminator}(${variants.join(',')})`;
      }
      case 'map':
        return `Map(${type.keyType ? this.type(type.keyType, false, bases, nested) : ''};${this.type(type.valueType, false, bases, nested)})`;
    }
  }

  /** A discriminator's property and every mapping entry, the target read as the variants are. */
  private discriminator(
    discriminator: { property: string; mapping: Record<string, string> },
    bases: BasesSpelling,
    nested?: string[],
  ): string {
    const entries = Object.entries(discriminator.mapping)
      .map(([value, target]) => `${value}=${this.reference(target, bases, nested)}`)
      .sort();
    return `@${discriminator.property}{${entries.join(',')}}`;
  }

  /**
   * How a key spells a reference to the model `name`: an error body by its
   * own key (`spelled`), any other model by its name. The one place where
   * a key reads a nested error body, so `nested` holds each of them.
   */
  private reference(name: string, bases: BasesSpelling, nested?: string[]): string {
    if (!this.errorOnly.has(name)) return `R:${name}`;
    nested?.push(name);
    return `M{${this.spelled(name, bases)}}`;
  }
}

/**
 * One field per name the members declare, in the order the shared model
 * lists them: the first member's fields, then the optional fields each
 * later member adds, in its order.
 */
function sharedFieldOrder(members: readonly Model[]): Field[] {
  const order: Field[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    for (const field of member.fields) {
      if (seen.has(field.name)) continue;
      seen.add(field.name);
      order.push(field);
    }
  }
  return order;
}

/** The members' fields of one name, in member order; a member without the field adds none. */
function siblingsOf(members: readonly Model[], name: string): Field[] {
  return members.flatMap((member) => member.fields.filter((field) => field.name === name));
}

/**
 * For every field the members type as a string (by name), the values pinned
 * and whether any member leaves it free. An optional field a member lacks
 * neither pins nor frees it: that member's body never carries the field.
 */
function pinnedValues(members: readonly Model[]): Map<string, PinnedValues> {
  const pinned = new Map<string, PinnedValues>();
  for (const field of sharedFieldOrder(members)) {
    const inners = siblingsOf(members, field.name).map((sibling) => unwrapNullable(sibling.type));
    if (!inners.every(isStringLike)) continue;
    const entry: PinnedValues = { values: new Set(), open: false };
    for (const inner of inners) {
      if (inner.kind === 'literal' && typeof inner.value === 'string') entry.values.add(inner.value);
      else if (inner.kind === 'enum' && isStringValuedInlineEnum(inner)) {
        for (const value of inner.values!) entry.values.add(String(value));
      } else entry.open = true;
    }
    pinned.set(field.name, entry);
  }
  return pinned;
}

/** The field set of the OAuth 2.0 error response. */
const OAUTH_ERROR_FIELDS = ['error', 'error_description'];

/** The fields that carry an error code; a body pinned on one is named from the value alone. */
const ERROR_CODE_FIELDS = ['code', 'error'];

/**
 * Whether `component`, whose key is the group's, can stand for `member`.
 * Its `deprecated` flags decide on their own, whatever the member's are,
 * so a flag a body flips never moves the body on or off a component
 * (#671). It is live: a deprecated component takes no body, live or
 * deprecated, as it takes no inline copy anywhere else (`ownerFlagAdmits`,
 * #441, #629), so no live site resolves to a deprecated model. And it
 * deprecates no field the member carries (`deprecatedCarried`), live or
 * deprecated there: a component `ErrorBody` whose `message` is deprecated
 * would give a `{ message }` body whose `message` is live a notice its
 * schema never wrote (#629), and taking the one whose `message` is
 * deprecated, as it did until #671, made that body's own flag choose
 * between `ErrorBody` and `GetNoteError404` — a retype, breaking then, for
 * an edit that is additive on the body's own model. A field the component
 * deprecates and the member does not carry is nothing to the member; a
 * live field of the component takes the member's deprecated one as the
 * live model takes a deprecated body (`flagAdmits`), announced by `claim`
 * since the field is the flag's only carrier. The rest of the component
 * has to fit the member too: its shape (`shapeFits`) and its limits
 * (`limitedPlaces`). Each of the four is a reason `refusalOf` gives, which
 * the warning that leaves a member tells with its remedy.
 */
function componentAccepts(component: Model, member: Model, keys: ModelKeys): boolean {
  const why = refusalOf(component, member, keys, true);
  return !why.shape && why.limits.length === 0 && !why.deprecated && why.deprecates.length === 0;
}

/**
 * Why the model that holds a shared name takes no body of a group: every
 * reason at once, since each alone keeps the body off (`componentAccepts`)
 * and a warning that told one of them would send its reader to the next.
 */
interface Refusal {
  /** The two differ in shape: their keys do, or the holder does not fit the body's fields (`shapeFits`). */
  shape: boolean;
  /** Where the holder writes a limit the body does not write the same (`limitedPlaces`), sorted. */
  limits: string[];
  /** The holder is deprecated. */
  deprecated: boolean;
  /** The fields the body carries that the holder deprecates (`deprecatedCarried`), sorted. */
  deprecates: string[];
}

/** Every reason `holder`, which holds the shared name of `member`'s group, does not take `member`; none when it does. `sameKey` says whether the holder's key is the group's. */
function refusalOf(holder: Model, member: Model, keys: ModelKeys, sameKey: boolean): Refusal {
  return {
    shape: !sameKey || !shapeFits(holder, member, keys),
    limits: limitedPlaces(holder, member, keys),
    deprecated: holder.deprecated === true,
    deprecates: deprecatedCarried(holder, member),
  };
}

/**
 * How the warning that leaves a body off the model `name` ends: the rule
 * behind each flag that keeps it off, then one remedy per reason, then
 * `or rename one` — so that following every remedy takes the body, and
 * renaming one frees the name. A difference in shape or limits needs no
 * rule: `give the two the same shape`, `the same limits on "message"`
 * (`of their own` for the models' own limits). A deprecated holder, and
 * each field it deprecates that the body carries, is told as the rule it
 * is, since the two may print one shape (#671): `"ErrorBody" deprecates
 * "message", and takes no inline body carrying a field it deprecates,
 * whether the body deprecates the field or not; make "message" live on
 * "ErrorBody", or rename one`. A body that also has a `hint` the holder
 * lacks reads `…; give the two the same shape, and make "message" live on
 * "ErrorBody", or rename one`.
 */
function remediesFor(name: string, why: Refusal): string {
  const quoted = (names: readonly string[]): string => names.map((each) => `"${each}"`).join(', ');
  const rules: string[] = [];
  const steps: string[] = [];
  const alike: string[] = [];
  if (why.shape) alike.push('the same shape');
  if (why.limits.length > 0) {
    const fields = why.limits.filter((place) => place !== OWN_LIMITS);
    const places = [
      ...(fields.length < why.limits.length ? ['of their own'] : []),
      ...(fields.length > 0 ? [`on ${quoted(fields)}`] : []),
    ];
    alike.push(`the same limits ${places.join(' and ')}`);
  }
  if (alike.length > 0) steps.push(`give the two ${alike.join(' and ')}`);
  if (why.deprecated) {
    rules.push(`"${name}" is deprecated, and takes no inline body, deprecated or live`);
    steps.push(`make "${name}" live`);
  }
  if (why.deprecates.length > 0) {
    const fields = quoted(why.deprecates);
    rules.push(
      `"${name}" deprecates ${fields}, and takes no inline body carrying a field it deprecates, whether the body deprecates the field or not`,
    );
    steps.push(`make ${fields} live on "${name}"`);
  }
  const remedy = steps.length > 1 ? `${steps.slice(0, -1).join(', ')}, and ${steps[steps.length - 1]}` : steps[0];
  return `${[...rules, remedy].join('; ')}, or rename one`;
}

/** The names of the fields `member` carries that `component` deprecates, whatever flag the member gives them, sorted. */
function deprecatedCarried(component: Model, member: Model): string[] {
  return member.fields
    .filter((field) => component.fields.some((own) => own.name === field.name && own.deprecated === true))
    .map((field) => field.name)
    .sort();
}

/**
 * Whether `component` fits `member` in shape, its `deprecated` flags and
 * its limits aside (`componentAccepts` reads those): it declares every
 * field the member has, required or optional as the member has it, of the
 * member's type and domain name, so no body loses a field or a hint by
 * folding onto it; and it admits every value the member pins — a string
 * field the member pins is, on the component, a plain string, or, when the
 * member does not leave it free, a literal or inline enum holding every
 * pinned value. The key reads every string as one, so this is what tells a
 * component the body can reference from one that would narrow its codes.
 */
function shapeFits(component: Model, member: Model, keys: ModelKeys): boolean {
  for (const field of member.fields) {
    const own = component.fields.find((f) => f.name === field.name);
    if (
      !own ||
      own.required !== field.required ||
      own.domainName !== field.domainName ||
      keys.type(own.type, true) !== keys.type(field.type, true)
    ) {
      return false;
    }
  }
  for (const [name, { values, open }] of pinnedValues([member])) {
    const field = component.fields.find((f) => f.name === name);
    if (!field) return false;
    const type = unwrapNullable(field.type);
    if (type.kind === 'primitive' && type.type === 'string' && !type.format) continue;
    if (open) return false;
    if (type.kind === 'literal') {
      if (values.size !== 1 || !values.has(String(type.value))) return false;
      continue;
    }
    if (type.kind === 'enum' && type.values) {
      const allowed = new Set(type.values.map((value) => String(value)));
      if ([...values].some((value) => !allowed.has(value))) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** How `limitedPlaces` names the models' own limits, beside the names of fields. */
const OWN_LIMITS = '';

/**
 * Where `component` is stricter than `member`, sorted: a limit it writes
 * that the member does not write the same, on the model itself
 * (`OWN_LIMITS`) or, by the field's name, on a field or any level of the
 * field's type (`typeNoStricter`: the type's own, an array's items, a
 * map's values, a union's variants; #611). A component takes a member only
 * when there is no such place, so no body is narrowed by folding onto it
 * (the key leaves limits out, as the shared model merges them). A field
 * the component lacks, or types another way, is a difference of shape
 * (`shapeFits`) and has no limits to compare.
 */
function limitedPlaces(component: Model, member: Model, keys: ModelKeys): string[] {
  const places: string[] = [];
  if (!noStricter(component.constraints, member.constraints)) places.push(OWN_LIMITS);
  for (const field of member.fields) {
    const own = component.fields.find((f) => f.name === field.name);
    if (!own || keys.type(own.type, true) !== keys.type(field.type, true)) continue;
    if (!noStricter(own.constraints, field.constraints) || !typeNoStricter(own.type, field.type, keys)) {
      places.push(field.name);
    }
  }
  return places.sort();
}

/** Whether every limit `component` writes, `member` writes the same: the component admits at least what the member does. */
function noStricter(component: Constraints | undefined, member: Constraints | undefined): boolean {
  if (component === undefined) return true;
  const own = member ?? {};
  return Object.entries(component).every(
    ([keyword, value]) => stableJson(value) === stableJson(own[keyword as keyof Constraints]),
  );
}

/**
 * Whether `component` admits at least what `member` does at every level of
 * the type (#611): every limit it carries — its own (`noStricter`), its
 * items' at every depth, its values' and keys', its variants' and its
 * inner's under a nullable wrapper — `member` carries the same. The two
 * read as one key (`ModelKeys.type`), so they are of one kind at every
 * level, a direct string the key reads as one `S` aside, and that string's
 * pinned values are compared by `componentAccepts`; a reference to a model
 * or an enum carries no limit and ends the walk. A union's variants are
 * matched by their key, not their position, since the key sorts them: each
 * variant the member writes is admitted when a variant of the component
 * with the same shape is no stricter than it, whichever order either side
 * wrote them in.
 */
function typeNoStricter(component: TypeRef, member: TypeRef, keys: ModelKeys): boolean {
  if (!noStricter(typeRefConstraints(component), typeRefConstraints(member))) return false;
  switch (component.kind) {
    case 'nullable':
      return member.kind === 'nullable' && typeNoStricter(component.inner, member.inner, keys);
    case 'array':
      return (
        member.kind === 'array' &&
        sameArrayPrefix(component, member, (a, b) => typeNoStricter(a, b, keys)) &&
        typeNoStricter(component.items, member.items, keys)
      );
    case 'map':
      return (
        member.kind === 'map' &&
        (component.keyType === undefined ||
          member.keyType === undefined ||
          typeNoStricter(component.keyType, member.keyType, keys)) &&
        typeNoStricter(component.valueType, member.valueType, keys)
      );
    case 'union': {
      if (member.kind !== 'union') return false;
      const byKey = new Map<string, TypeRef[]>();
      for (const variant of component.variants) {
        const key = keys.type(variant, false);
        const alike = byKey.get(key);
        if (alike) alike.push(variant);
        else byKey.set(key, [variant]);
      }
      return member.variants.every((variant) =>
        (byKey.get(keys.type(variant, false)) ?? []).some((own) => typeNoStricter(own, variant, keys)),
      );
    }
    default:
      return true;
  }
}

/**
 * `{ code: string, message?: string | null, detail as reason: Note }`: a
 * model's fields with their requiredness, domain name and type, so that a
 * warning printing two shapes says what tells them apart (#515), and
 * `(deprecated)` after a deprecated field's name
 * (`{ message (deprecated): string }`), so a warning says which side
 * deprecates a field (#629); the model's own flag is said by the holder.
 * The bases it names lead (`extends PetError, Retryable { … }`; #755),
 * since two bodies that differ there alone ask for one name; `based:
 * false` leaves them out, for a component told to a body that names none,
 * which is measured against the component's fields alone
 * (`ModelKeys.holds`).
 */
function shapeOf(model: Model, based = true): string {
  const bases = based ? basesOf(model) : [];
  const built = bases.length > 0 ? `extends ${bases.join(', ')} ` : '';
  if (model.fields.length === 0) return `${built}{ }`;
  const fields = model.fields.map(
    (field) =>
      `${field.name}${field.required ? '' : '?'}${field.deprecated ? ' (deprecated)' : ''}${field.domainName === undefined ? '' : ` as ${field.domainName}`}: ${describeType(field.type)}`,
  );
  return `${built}{ ${fields.join(', ')} }`;
}

/** The names of the bases a model names (`Model.bases`), in order; none for a model that names none. */
function basesOf(model: Model): string[] {
  return (model.bases ?? []).flatMap((base) => (base.kind === 'model' ? [base.name] : []));
}

/** A type as a warning prints it: `string`, `string (date-time)`, `"gone"`, `Note`, `string | null`, `(Note | Tag)[]`, `map<string>`. */
function describeType(type: TypeRef): string {
  switch (type.kind) {
    case 'model':
      return type.name;
    case 'enum':
      return type.name || `enum (${(type.values ?? []).map((value) => JSON.stringify(value)).join(' | ')})`;
    case 'literal':
      return JSON.stringify(type.value);
    case 'primitive':
      return type.format ? `${type.type} (${type.format})` : type.type;
    case 'array': {
      const items = describeType(type.items);
      return type.items.kind === 'union' || type.items.kind === 'nullable' ? `(${items})[]` : `${items}[]`;
    }
    case 'nullable':
      return `${describeType(type.inner)} | null`;
    case 'union':
      return type.variants.map(describeType).join(' | ');
    case 'map':
      return `map<${describeType(type.valueType)}>`;
  }
}

/**
 * The one string field among `names` every member of a group pins to one
 * value, when there is exactly one such field and the value can name a
 * model.
 */
function singlePinned(
  pinned: ReadonlyMap<string, PinnedValues>,
  names: ReadonlySet<string>,
): { field: string; value: string } | undefined {
  const single = [...pinned.entries()].filter(
    ([field, { values, open }]) => names.has(field) && values.size === 1 && !open,
  );
  if (single.length !== 1) return undefined;
  const [field, { values }] = single[0];
  const value = [...values][0];
  const word = toPascalCase(value);
  // A value that is empty or starts with a digit (`4001`) names nothing.
  if (word.length === 0 || /^\d/.test(word)) return undefined;
  return { field, value };
}

/**
 * Whether a body's name spells more than its named fields' names: some
 * field's token carries a qualifier — `Nullable`, a type or format, a
 * value, a domain name after `As`, `List`, `Or`, a nested body's fields. No
 * qualifier is beyond what a field name can spell, in the IR or once an
 * emitter re-cases it (`code_integer` is `CodeInteger`, as `code: integer`
 * is), so the fold cannot keep the two apart by spelling; it orders a plain
 * shape before a qualified one instead, so that adding the qualified shape
 * leaves the plain one's model as it is.
 */
function qualified(model: Model, naming: NamingContext): boolean {
  const visiting = new Set([model.name]);
  return namedFields(model).some((field) => fieldToken(field, true, naming, visiting) !== toPascalCase(field.name));
}

/** A plain string a name need not spell: a free, pinned or enumerated string under no `null`, no format and no domain name. */
function isPlainString(field: Field): boolean {
  return field.domainName === undefined && isStringLike(field.type);
}

/**
 * The name a group takes, read from the fields `namedFields` gives — the
 * required ones, or every field under `Optional` when none is required:
 * `ErrorBody` for `{ message }`, `OAuthErrorBody` for
 * `{ error, error_description }`, else the base plus `With` and a token per
 * further field (`fieldToken`). The fields the family implies — `message`,
 * or `error` and `error_description` in the OAuth format — and the field a
 * value-named group pins are left out only while they are plain strings;
 * one that admits `null`, has a format or carries a domain name is spelled
 * like any other field (`ErrorBodyWithNullableMessage`,
 * `OAuthErrorBodyWithErrorInteger`, `GoneErrorBodyWithNullableCode`), so two
 * shapes that differ there never ask for one name. A body of the
 * `ErrorBody` family with no required `message` ends in `WithoutMessage`. A
 * group every member of which pins one named string field to one value is
 * named from the value instead — followed by the field's name unless it is
 * `code` or `error` — plus `With` and the tokens of any further fields, a
 * nested body's own fields left out.
 */
function bodyName(
  representative: Model,
  pinned: ReadonlyMap<string, PinnedValues>,
  naming: NamingContext,
  on = '',
): string {
  if (representative.fields.length === 0) return `${ERROR_BODY_BASE}${on}Empty`;
  const read = namedFields(representative);
  const optional = !read[0].required;
  const fields = [...read].sort(byFieldName);
  const names = new Set(fields.map((field) => field.name));
  const oauth = OAUTH_ERROR_FIELDS.every((name) => names.has(name));
  const base = `${optional ? OPTIONAL_PREFIX : ''}${oauth ? 'OAuth' : ''}${ERROR_BODY_BASE}`;
  const single = singlePinned(pinned, names);
  const implied = new Set<string>(oauth ? OAUTH_ERROR_FIELDS : ['message']);
  if (single) implied.add(single.field);
  const extras = fields
    .filter((field) => !(implied.has(field.name) && isPlainString(field)))
    .map((field) => fieldToken(field, single === undefined, naming, new Set([representative.name])));
  const suffix = extras.length === 0 ? '' : `With${extras.join('')}`;
  const without = !oauth && !names.has('message') ? WITHOUT_MESSAGE : '';
  if (single === undefined) return `${base}${on}${suffix}${without}`;
  const field = ERROR_CODE_FIELDS.includes(single.field) ? '' : toPascalCase(single.field);
  return `${toPascalCase(single.value)}${field}${base}${on}${suffix}${without}`;
}

/**
 * The token a field contributes to a body's name: its name in PascalCase,
 * its domain name after `As` when it has one, and what its type adds
 * (`typeToken`).
 */
function fieldToken(field: Field, qualify: boolean, naming: NamingContext, visiting: ReadonlySet<string>): string {
  const word = `${toPascalCase(field.name)}${field.domainName === undefined ? '' : `As${toPascalCase(field.domainName)}`}`;
  return typeToken(word, field.type, qualify, naming, visiting);
}

/**
 * `word` qualified by what `type` adds: `Nullable` first for a type that
 * admits `null`; a union's variants joined with `Or`; `List` appended for
 * an array of plain values, after what the item scalar adds; and, when
 * `qualify` is set, a nested error body's own required fields prefixed, so
 * `errors` arrays of different items read apart (`CodeFieldErrors`,
 * `ConstraintsPropertyErrors`). A scalar that is not a plain string follows
 * the word, a non-string `const` or inline `enum` by its values
 * (`scalarToken`). A reference to a component or a named enum, a map and an
 * untyped schema add nothing.
 */
function typeToken(
  word: string,
  type: TypeRef,
  qualify: boolean,
  naming: NamingContext,
  visiting: ReadonlySet<string>,
): string {
  switch (type.kind) {
    case 'nullable':
      return `Nullable${typeToken(word, type.inner, qualify, naming, visiting)}`;
    case 'union': {
      // Sorted, as the key sorts the variants: the name does not depend on
      // which member of the group wrote the union first.
      const tokens = type.variants.map((variant) => typeToken(word, variant, qualify, naming, visiting));
      return [...new Set(tokens)].sort().join('Or') || word;
    }
    case 'array': {
      const items = unwrapNullable(type.items);
      if (items.kind === 'model' || items.kind === 'union') {
        return typeToken(word, items, qualify, naming, visiting);
      }
      return `${scalarToken(word, type.items)}List`;
    }
    case 'model': {
      const nested = qualify && naming.errorOnly.has(type.name) ? naming.byName.get(type.name) : undefined;
      // A cycle among error bodies reads as the field's name alone.
      const own = nested && !visiting.has(nested.name) ? nestedPrefix(nested, naming, visiting) : '';
      return `${own}${word}`;
    }
    case 'primitive':
    case 'literal':
    case 'enum':
      return scalarToken(word, type);
    default:
      return word;
  }
}

/**
 * `word` followed by what a scalar adds: nothing for a plain string, a
 * string literal, an inline enum of strings, a named enum or an untyped
 * schema; `Nullable` for an array item that admits `null` (`TagsNullableList`
 * for `(string | null)[]`, apart from `NullableTagsList` for
 * `string[] | null`); a format (`DateTime`, `Int64`) or type (`Integer`,
 * `Number`, `Boolean`) in PascalCase; a non-string `const` by its value
 * (`Status404`, `OkTrue`, `RatioMinus1Point5`) and an inline
 * enum of non-string values by its values, sorted as the key sorts them
 * (`sortedEnumValues`) so that reordering the entries renames nothing, and
 * joined with `Or` (`Status404Or410`), since the key keeps those values and
 * nothing combines them (#515). A number is set off by `No` from a word
 * that ends in a digit (`V2No3`), as every number in a name is
 * (`numberedName`).
 */
function scalarToken(word: string, type: TypeRef): string {
  switch (type.kind) {
    case 'nullable':
      return scalarToken(`${word}Nullable`, type.inner);
    case 'primitive':
      if (type.type === 'unknown' || (type.type === 'string' && !type.format)) return word;
      return `${word}${toPascalCase(type.format ?? type.type)}`;
    case 'literal':
      return typeof type.value === 'string' ? word : valueToken(word, type.value);
    case 'enum':
      if (!type.values || isStringValuedInlineEnum(type)) return word;
      return enumValuesToken(word, type.values);
    default:
      return word;
  }
}

/**
 * `word` followed by an inline enum's values, sorted as the key sorts them
 * (`sortedEnumValues`) and joined with `Or`, each spelled as a literal's is
 * (`valueToken`): `Status404Or410`, `CodesAOrB`, `V2No3Or4`.
 */
function enumValuesToken(word: string, values: readonly (string | number)[]): string {
  return sortedEnumValues(values)
    .map((value, i) => valueToken(i === 0 ? word : 'Or', value))
    .join('');
}

/** `word` followed by a literal's value: `True`, `False`, `Null`, a number with `-` as `Minus` and `.` as `Point`, a string in PascalCase. */
function valueToken(word: string, value: string | number | boolean | null): string {
  if (typeof value === 'string') return `${word}${toPascalCase(value)}`;
  if (typeof value === 'boolean') return `${word}${value ? 'True' : 'False'}`;
  if (value === null) return `${word}Null`;
  const spelled = String(value)
    .replace('-', 'Minus')
    .replace('.', 'Point')
    .replace(/[^A-Za-z0-9]/g, '');
  return numberedName(word, spelled);
}

/**
 * The tokens of a nested error body's own named fields — every one, the
 * ones its parent also has included, so `[{ code, message }]` and
 * `[{ code }]` read apart (`CodeMessageErrors`, `CodeErrors`) — sorted by
 * field name and joined, each read as a body's own are so a body nested
 * deeper reads the same way.
 */
function nestedPrefix(item: Model, naming: NamingContext, visiting: ReadonlySet<string>): string {
  const inner = new Set([...visiting, item.name]);
  return [...namedFields(item)]
    .sort(byFieldName)
    .map((field) => fieldToken(field, true, naming, inner))
    .join('');
}

/**
 * The name of a nested error body `item` reached through `field` of a body
 * `parent` named `parentName`: the parent's name plus the field, singular
 * for an array item, replacing the field where the parent's name already
 * ends in it. The singular is the one the same field gives its items on a
 * component: the field's PascalCased name with its trailing word
 * singularized (`singularizeTrailingWord`, which `qualifyInlineModelName`
 * reads a component's field by), so `canvases` is `Canvas`, `series` is
 * `Series` and `tax_series` is `TaxSeries` — `ErrorBodyCanvasWithReason`
 * for `{ message, canvases?: [{ reason }] }`, as `Pet` + `canvases` is
 * `PetCanvas` (#665; the field was singularized as the document spells it
 * before, so a lowercase `canvases` missed the safe list and was
 * `ErrorBodyCanvaseWithReason`, and `series` `ErrorBodySeryWithStep`). A
 * field that is its own singular (`series`, `status`, `tags`, `data`) has
 * no plural to replace: under a parent whose name ends in it, the
 * replacement would be the parent's own name, which the parent holds, so
 * the word follows the parent's name as an object field's does —
 * `ErrorBodyWithReasonSeriesSeries` for `{ message, series: [{ reason }] }`
 * on `ErrorBodyWithReasonSeries`, as `detail: { reason }` is
 * `ErrorBodyWithReasonDetailDetail` on `ErrorBodyWithReasonDetail`. When
 * the field is not among the ones the parent's name reads (an optional
 * one), that name says nothing of the item, so the item's own fields follow
 * after `With`, as they prefix the field in a required parent's name —
 * `ErrorBodyDetailWithReason` for `{ message, detail?: { reason } }` — so
 * two items under one optional field never ask for one name.
 */
function nestedName(
  parentName: string,
  parent: Model,
  field: Field,
  item: Model,
  naming: NamingContext,
  on = '',
): string {
  const word = toPascalCase(field.name);
  const inArray = unwrapNullable(field.type).kind === 'array';
  const itemWord = inArray ? singularizeTrailingWord(word) : word;
  const base =
    inArray && itemWord !== word && parentName.endsWith(word)
      ? `${parentName.slice(0, -word.length)}${itemWord}`
      : `${parentName}${itemWord}`;
  if (namedFields(parent).includes(field)) return `${base}${on}`;
  const own = nestedPrefix(item, naming, new Set([parent.name]));
  return own.length === 0 ? `${base}${on}` : `${base}${on}With${own}`;
}

/**
 * One shared model for `members`, carrying every field any member declares
 * (`sharedFieldOrder`): each field's type reads as the group reads it
 * (`sharedFieldType`); its description, link (`externalDocs`), access
 * flags, default, limits and extensions are kept when every member that has
 * the field wrote the same one — the link whatever the fold made of the
 * type, as the description is (#666: it was dropped with the examples, so
 * `code: const a` beside `code: const b`, both linking to one page, lost
 * the link by becoming `ErrorBodyCode`) — the example only while the type
 * is still the member's own, its domain name when every member that hints
 * the field agrees (`sharedDomainName`), and its `deprecated` when every
 * member that carries the field deprecates it (`sharedDeprecated`), as the
 * model is deprecated only when every member is (`sharedModelDeprecated`):
 * a deprecated member, or a member's deprecated field, folds onto a live
 * one with a warning, as a deprecated inline copy folds onto its live twin
 * (#441, #629). The model names the bases its members name — the same
 * ones, in one order, for every member, since they are part of the key —
 * and a field the base every member takes it from (#755).
 *
 * The model's own `description` and `externalDocs` are the members' — the
 * text and link each body's schema gave its model, an `allOf` body's
 * wrapper layer's included — each kept when every member wrote the same
 * one and absent otherwise, as its limits and extensions are (#666): two
 * `{ message }` bodies described "Why the request failed." are an
 * `ErrorBody` described so, a lone body's are its model's, and a member
 * that wrote none, or another text, leaves the model without one. Two
 * links are the same when their `url` and their own `description` are.
 */
function buildSharedModel(
  name: string,
  members: readonly Model[],
  pinned: ReadonlyMap<string, PinnedValues>,
  enumValuesByField: ReadonlyMap<string, ReadonlySet<string>>,
  enumNamesByField: ReadonlyMap<string, string>,
  renames: ReadonlyMap<string, string>,
): Model {
  const representative = members[0];
  const fields: Field[] = sharedFieldOrder(members).map((field) => {
    const siblings = siblingsOf(members, field.name);
    const agree = <K extends keyof Field>(key: K): Field[K] | undefined =>
      siblings.every((sibling) => stableJson(sibling[key]) === stableJson(field[key])) ? field[key] : undefined;
    const constraints = agree('constraints');
    const { type, changed } = sharedFieldType(
      siblings,
      pinned.get(field.name),
      enumValuesByField,
      enumNamesByField,
      renames,
      constraints,
    );
    const shared: Field = { name: field.name, type, required: field.required };
    const domainName = sharedDomainName(name, members, field.name);
    if (domainName !== undefined) shared.domainName = domainName;
    const description = agree('description');
    if (description !== undefined) shared.description = description;
    // The link is documentation, as the text is: kept whenever the members
    // agree on it, whatever the fold made of the type (#666).
    const externalDocs = agree('externalDocs');
    if (externalDocs !== undefined) shared.externalDocs = externalDocs;
    const readOnly = agree('readOnly');
    if (readOnly !== undefined) shared.readOnly = readOnly;
    const writeOnly = agree('writeOnly');
    if (writeOnly !== undefined) shared.writeOnly = writeOnly;
    if (sharedDeprecated(name, members, field.name)) shared.deprecated = true;
    const defaultValue = agree('default');
    if (defaultValue !== undefined) shared.default = defaultValue;
    if (constraints !== undefined) shared.constraints = constraints;
    const extensions = agree('extensions');
    if (extensions !== undefined) shared.extensions = extensions;
    if (!changed) {
      const example = agree('example');
      if (example !== undefined) shared.example = example;
      const examples = agree('examples');
      if (examples !== undefined) shared.examples = examples;
    }
    // The field is a base's where every member takes it from that base
    // (#755), whatever the fold made of its type: an enum shared under
    // another name still lists the base's values, and where it has come to
    // list more the field is no longer the base's declaration, which
    // `settleBases` reads on the models as they end — the base is then
    // none, as it is for a component whose field a fold changed.
    const inheritedFrom = agree('inheritedFrom');
    if (inheritedFrom !== undefined) shared.inheritedFrom = inheritedFrom;
    return shared;
  });
  const model: Model = { name, fields };
  // The bases every member names, which the key holds the same and in one
  // order for the whole group (`ModelKeys.of`; #755).
  if (representative.bases && representative.bases.length > 0) model.bases = representative.bases;
  const agree = <K extends keyof Model>(key: K): Model[K] | undefined =>
    members.every((member) => stableJson(member[key]) === stableJson(representative[key]))
      ? representative[key]
      : undefined;
  // The bodies' own text and link, each kept when every member wrote the
  // same one, as their `x-` keys are below; a member that wrote none
  // disagrees with one that wrote some (#666).
  const description = agree('description');
  if (description !== undefined) model.description = description;
  const externalDocs = agree('externalDocs');
  if (externalDocs !== undefined) model.externalDocs = externalDocs;
  if (sharedModelDeprecated(name, members)) model.deprecated = true;
  const constraints = agree('constraints');
  if (constraints !== undefined) model.constraints = constraints;
  if (representative.typeParams !== undefined) model.typeParams = representative.typeParams;
  const extensions = agree('extensions');
  if (extensions !== undefined) model.extensions = extensions;
  if (representative.variants) {
    const union = simplifyType({
      kind: 'union',
      variants: representative.variants.map((variant) => rewritten(variant, renames)),
      ...(representative.compositionKind && { compositionKind: representative.compositionKind }),
    });
    model.variants = union.kind === 'union' ? union.variants : [union];
    if (representative.compositionKind !== undefined) model.compositionKind = representative.compositionKind;
  }
  if (representative.discriminator) {
    const mapping: Record<string, string> = {};
    for (const [value, target] of Object.entries(representative.discriminator.mapping)) {
      mapping[value] = renames.get(target) ?? target;
    }
    model.discriminator = { property: representative.discriminator.property, mapping };
  }
  return model;
}

/**
 * The domain name the shared model `name` gives its field `field`: the one
 * every member that hints the field gives it (a named field's is part of the
 * key, so the members agree; an optional field's is applied by whichever
 * members carry it, #506), or none, with a warning, when two members hint
 * it differently — a hint keyed by the shared name applies after the fold.
 */
function sharedDomainName(name: string, members: readonly Model[], field: string): string | undefined {
  const hinted = members.flatMap((member) => {
    const own = member.fields.find((f) => f.name === field);
    return own?.domainName === undefined ? [] : [{ member: member.name, domainName: own.domainName }];
  });
  const distinct = new Set(hinted.map(({ domainName }) => domainName));
  if (distinct.size <= 1) return hinted[0]?.domainName;
  const list = hinted.map(({ member, domainName }) => `"${member}" as "${domainName}"`).join(', ');
  console.warn(
    `[oagen] Warning: The shared error body "${name}" keeps "${field}" under its own name: its bodies hint it apart (${list}); hint it once, keyed by "${name}"`,
  );
  return undefined;
}

/**
 * Whether the shared model `name` is deprecated: every member is. A body's
 * own `deprecated` is not shape (its name never depends on its own flag,
 * #441), so a group may mix the flags; it then stays live, since a
 * deprecated model would type the live members' sites as deprecated, and
 * the deprecated members are announced (`settleDeprecated`, #629).
 */
function sharedModelDeprecated(name: string, members: readonly Model[]): boolean {
  const flagged = members.map((member) => ({ member: member.name, deprecated: member.deprecated === true }));
  return settleDeprecated(name, undefined, flagged);
}

/**
 * Whether the shared model `name` deprecates its field `field`: every
 * member that carries the field does. A field's `deprecated` is not shape
 * either (#629), so the members may flag it apart; the field then stays
 * live, since a deprecated field would give the live members' readers a
 * notice their schemas never wrote, and the members that deprecate it are
 * announced (`settleDeprecated`), the field being the flag's only carrier.
 */
function sharedDeprecated(name: string, members: readonly Model[], field: string): boolean {
  const flagged = members.flatMap((member) => {
    const own = member.fields.find((f) => f.name === field);
    return own === undefined ? [] : [{ member: member.name, deprecated: own.deprecated === true }];
  });
  return settleDeprecated(name, field, flagged);
}

/** Whether every one of `flagged` is deprecated; when only some are, they are announced (`warnDeprecatedFold`) and the answer is no. */
function settleDeprecated(
  name: string,
  field: string | undefined,
  flagged: ReadonlyArray<{ member: string; deprecated: boolean }>,
): boolean {
  const deprecated = flagged.filter((entry) => entry.deprecated).map((entry) => entry.member);
  if (deprecated.length === flagged.length) return flagged.length > 0;
  if (deprecated.length > 0) {
    const live = flagged.filter((entry) => !entry.deprecated).map((entry) => `"${entry.member}"`);
    warnDeprecatedFold(name, field, deprecated, live.join(', '));
  }
  return false;
}

/**
 * The warning a deprecated body, or a body's deprecated field, folding onto
 * a live one of its shape is announced with — the shared model its live
 * twins make, or a live component of the name (`claim`) — as a deprecated
 * inline copy a live declared model admits is announced everywhere else
 * (`deprecatedFoldWarning`): the flag has no carrier once the body folds,
 * so the readers of its site lose the notice (#629). For a component,
 * printed only once `fold` knows its result is kept, after every group has
 * claimed a name, so a pass that runs again announces each fold once.
 */
function warnDeprecatedFold(
  name: string,
  field: string | undefined,
  deprecated: readonly string[],
  live: string,
): void {
  const subject =
    field === undefined ? `The shared error body "${name}" is` : `The shared error body "${name}" has "${field}"`;
  const list = deprecated.map((member) => `"${member}"`).join(', ');
  console.warn(`[oagen] Warning: ${subject} declared deprecated by ${list} and live by ${live} — keeping it live`);
}

/**
 * The type a shared model gives a field, read from the members' `siblings`
 * of it. A string the group pins — a `const`, an inline `enum`, beside a
 * plain `string` — is read as a whole: two or more distinct values make the
 * enum shared by every error body with a field of that name,
 * `<ErrorBody><Field>`, holding every value any body pins it to (a string
 * when that name is taken); one value every member pins stays that literal;
 * one value beside free strings is a string; and the field admits `null`
 * when any member's does. Any other type every member wrote alike is that
 * type, its references to folded models repointed and every inline enum in
 * it, read by its sorted values, named by `fold` from the field once the
 * shared models are built (#612); an optional field the members type
 * differently is the union of the types they wrote, sorted so the order
 * does not depend on the members' (`unionOf`). The type carries
 * the limits the field does: `constraints`, the ones every member wrote,
 * or none when they differ; and below its top level — an array's items, a
 * map's values, a union's variants — the limits every member that wrote
 * that level agrees on, each level kept or dropped on its own
 * (`agreedLimits`; #611), since two types that differ only in a limit are
 * one shape (`limitlessShape`), as are two unions that list one set of
 * variants in different orders, never two members of a union; and a union
 * whose variants are left alike once their limits are dropped keeps one of
 * them, a lone survivor standing for the union (`simplifyType`), so no
 * `oneOf` of two plain strings, which admits nothing, is ever written.
 */
function sharedFieldType(
  siblings: readonly Field[],
  pinned: PinnedValues | undefined,
  enumValuesByField: ReadonlyMap<string, ReadonlySet<string>>,
  enumNamesByField: ReadonlyMap<string, string>,
  renames: ReadonlyMap<string, string>,
  constraints: Constraints | undefined,
): { type: TypeRef; changed: boolean } {
  const first = siblings[0];
  if (pinned) {
    const nullable = siblings.some((sibling) => sibling.type.kind === 'nullable');
    let type: TypeRef;
    const enumName = enumNamesByField.get(first.name);
    if (pinned.values.size >= 2 && enumName !== undefined) {
      const enumRef: EnumRef = {
        kind: 'enum',
        name: enumName,
        values: [...(enumValuesByField.get(first.name) ?? pinned.values)].sort(),
      };
      type = enumRef;
    } else if (pinned.values.size === 1 && !pinned.open) {
      type = { kind: 'literal', value: [...pinned.values][0], ...(constraints && { constraints }) };
    } else {
      type = { kind: 'primitive', type: 'string', ...(constraints && { constraints }) };
    }
    const wrapped: TypeRef = nullable ? { kind: 'nullable', inner: type } : type;
    return { type: wrapped, changed: stableJson(wrapped) !== stableJson(first.type) };
  }
  // An inline enum reads by its sorted values, as the key reads it, and not
  // by the name the parser minted it under per operation: two members that
  // list the same values, in any order, share one enum, which `fold` names
  // from the field once the shared models are built (#612); a type reads
  // without its limits at any level, so two members that differ
  // only in a limit on an array's items share one type, carrying the limits
  // they agree on; and a union reads with its variants sorted, as the key
  // reads them, so two members that list them in different orders share
  // one union (`limitlessShape`).
  const alike = new Map<string, TypeRef[]>();
  for (const sibling of siblings) {
    const own = normalizeInlineEnums(rewritten(sibling.type, renames), true);
    const type = constraints === undefined ? stripConstraints(own) : own;
    const key = stableJson(limitlessShape(type));
    const group = alike.get(key);
    if (group) group.push(type);
    else alike.set(key, [type]);
  }
  if (alike.size === 1) return { type: agreedLimits([...alike.values()][0]), changed: false };
  const types = [...alike.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, group]) => agreedLimits(group));
  return { type: unionOf(types, constraints), changed: true };
}

/**
 * One type for `types`, which read alike but for the limits they carry and
 * the order of their variants (`limitlessShape`): the first, with the
 * limits at every level — its own, its items', its values' and keys', its
 * variants' — kept where every one of them writes the same and dropped
 * where they differ (#611), as the shared model keeps a field's own
 * (`buildSharedModel`); a new tree wherever something is dropped, the
 * first itself when nothing is. A level's limits are kept or dropped as a
 * whole, as a field's own are: items `{ maxLength: 2, pattern: '^a' }`
 * beside `{ maxLength: 3, pattern: '^a' }` carry none. A union's variants
 * are read by shape, not by position, whichever order each member lists
 * them in: a shape every member lists with the same variants keeps the
 * first member's, and one they list apart merges into one variant
 * carrying the limits every variant of the shape, in every member, agrees
 * on, so no limit survives on one variant of a shape that another lacks
 * (`oneOf: [{ string, pattern: '^[a-z]+$' }, { string, pattern: '^[0-9]+$' }]`
 * beside the same with `'^[A-Z]+$'` is a plain `string`, never
 * `oneOf: [{ string, pattern: '^[a-z]+$' }, string]`, which rejects what
 * both bodies admit); the result keeps the first member's order, and
 * variants left alike are one, a lone survivor standing for the union
 * (`simplifyType`), since a `oneOf` of two plain strings admits nothing —
 * the survivor, a nested union the outer collapses onto included, taking
 * the limits the union itself agreed on, conjoined onto its own
 * (`withLimits`), so none is lost with the union. A `oneOf` the merge
 * widened a variant of beside a variant it may now overlap — one of the
 * same JSON value kind, or an untyped one (`mayOverlap`) — is read as
 * `anyOf`, since its variants can no longer promise to match one value at
 * a time (`oneOf: [{ string, pattern: '^b' }, { const: 'a' }]` beside the
 * same with `'^c'` is `anyOf: [string, 'a']`, which admits the `"a"` both
 * bodies do); one widened beside variants of other kinds only stays
 * `oneOf`.
 */
function agreedLimits(types: readonly TypeRef[]): TypeRef {
  const first = types[0];
  if (types.length === 1) return first;
  const of = <K extends TypeRef['kind']>(kind: K): Extract<TypeRef, { kind: K }>[] =>
    types.filter((type): type is Extract<TypeRef, { kind: K }> => type.kind === kind);
  const own = stableJson(typeRefConstraints(first));
  const agreed = types.every((type) => stableJson(typeRefConstraints(type)) === own);
  const top = agreed ? first : stripConstraints(first);
  switch (top.kind) {
    case 'nullable':
      return { kind: 'nullable', inner: agreedLimits(of('nullable').map((type) => type.inner)) };
    case 'array':
      return {
        ...top,
        items: agreedLimits(of('array').map((type) => type.items)),
        ...(top.prefixItems && {
          prefixItems: top.prefixItems.map((_, i) => agreedLimits(of('array').map((type) => type.prefixItems![i]))),
        }),
      };
    case 'map': {
      const maps = of('map');
      const keyTypes = maps.flatMap((type) => (type.keyType === undefined ? [] : [type.keyType]));
      return {
        ...top,
        valueType: agreedLimits(maps.map((type) => type.valueType)),
        ...(keyTypes.length === maps.length && { keyType: agreedLimits(keyTypes) }),
      };
    }
    case 'union': {
      // Each member's variants by shape (`limitlessShape`), each shape's in
      // the member's order with its index in the union.
      const byShape = of('union').map((union) => {
        const shapes = new Map<string, Array<{ variant: TypeRef; index: number }>>();
        union.variants.forEach((variant, index) => {
          const shape = stableJson(limitlessShape(variant));
          const alike = shapes.get(shape);
          if (alike) alike.push({ variant, index });
          else shapes.set(shape, [{ variant, index }]);
        });
        return shapes;
      });
      const variants = [...top.variants];
      const widened = new Set<string>(); // the shapes merged into one variant that admits more than some member's did
      for (const [shape, own] of byShape[0]) {
        // A shape every member lists with the same variants keeps the
        // first member's; one they list apart merges into one variant
        // carrying the limits every variant of the shape, in every
        // member, agrees on, so no limit survives on one variant of a
        // shape that another lacks (MichaelDeBoey, #639: `^[a-z]+$` kept
        // on one string beside a plain string rejects what both bodies
        // admit).
        const runs = byShape.map((member) => member.get(shape) ?? []);
        const readings = runs.map((run) =>
          run
            .map(({ variant }) => stableJson(variant))
            .sort()
            .join('\n'),
        );
        if (readings.every((reading) => reading === readings[0])) continue;
        const merged = agreedLimits(runs.flatMap((run) => run.map(({ variant }) => variant)));
        for (const { index } of own) variants[index] = merged;
        widened.add(shape);
      }
      const merged = simplifyType({ ...top, variants });
      // A lone survivor — the one variant left once the alike are dropped,
      // told by their count rather than by the survivor's kind, since the
      // survivor may be a union itself — takes the union's own agreed
      // limits, conjoined onto its own, the stricter bound winning
      // (`combineConstraints`): the string left of
      // `{ oneOf: [...], minLength: 1 }` is under `minLength: 1`, not one
      // that admits the empty string, and so is the `anyOf` or type list
      // the `oneOf` collapses onto (Greptile, #639).
      const distinct = new Set(variants.map((variant) => stableJson(variant))).size;
      if (distinct === 1) return withLimits(merged, top.constraints);
      if (merged.kind !== 'union' || merged.compositionKind !== 'oneOf' || widened.size === 0) return merged;
      // A `oneOf` promises its variants match one value at a time, which a
      // widened variant can break beside a variant it may now overlap —
      // one of the same JSON value kind, or an untyped one (`mayOverlap`):
      // `oneOf: [{ string, pattern: '^b' }, { const: 'a' }]` beside the
      // same with `'^c'` would be `oneOf: [string, 'a']`, rejecting the
      // `"a"` both bodies admit (Greptile, #639). Such a union is read as
      // `anyOf`; one widened beside variants of other kinds only (a string
      // beside an integer) stays `oneOf`.
      const overlaps = [...byShape[0]].some(([shape, own]) => {
        if (!widened.has(shape)) return false;
        const indices = new Set(own.map(({ index }) => index));
        return own.some(({ index }) =>
          variants.some((other, i) => !indices.has(i) && mayOverlap(variants[index], other)),
        );
      });
      if (!overlaps) return merged;
      const open: UnionType = { ...merged, compositionKind: 'anyOf' };
      return open;
    }
    default:
      return top;
  }
}

/**
 * `type` carrying `limits` conjoined onto its own (`combineConstraints`, the
 * stricter bound winning) on the node that can — the type itself, or the
 * `inner` of a nullable wrapper, whose keywords are the value's — as a new
 * tree; a `model` or `enum` reference carries none and is returned as it
 * is, as is `type` when `limits` is `undefined`.
 */
function withLimits(type: TypeRef, limits: Constraints | undefined): TypeRef {
  if (limits === undefined) return type;
  switch (type.kind) {
    case 'nullable':
      return { kind: 'nullable', inner: withLimits(type.inner, limits) };
    case 'primitive':
    case 'literal':
    case 'array':
    case 'map':
    case 'union':
      return { ...type, constraints: combineConstraints(type.constraints, limits) };
    default:
      return type;
  }
}

/**
 * The JSON value kinds `type` admits — `string`, `number` (an integer is
 * one), `boolean`, `null`, `array`, `object` (a map or a model) — or
 * `unknown` for an untyped schema and for a named enum whose values the
 * reference does not carry; a nullable wrapper adds `null` to its inner's,
 * a union gathers its variants'.
 */
function valueKinds(type: TypeRef): Set<string> {
  switch (type.kind) {
    case 'primitive':
      return new Set([type.type === 'integer' ? 'number' : type.type]);
    case 'literal':
      return new Set([type.value === null ? 'null' : typeof type.value]);
    case 'enum':
      return new Set(type.values?.map((value) => typeof value) ?? ['unknown']);
    case 'array':
      return new Set(['array']);
    case 'map':
    case 'model':
      return new Set(['object']);
    case 'nullable':
      return new Set([...valueKinds(type.inner), 'null']);
    case 'union':
      return new Set(type.variants.flatMap((variant) => [...valueKinds(variant)]));
  }
}

/** Whether one JSON value may match both `a` and `b`: they admit a value kind in common, or either admits any (`valueKinds`). */
function mayOverlap(a: TypeRef, b: TypeRef): boolean {
  const kinds = valueKinds(a);
  const others = valueKinds(b);
  return kinds.has('unknown') || others.has('unknown') || [...kinds].some((kind) => others.has(kind));
}

/**
 * An inline enum's values in the one order the key and the name read them
 * — numbers ascending, then strings in code-unit order — so that reordering
 * the entries in the document changes no shape and no name.
 */
function sortedEnumValues(values: readonly (string | number)[]): (string | number)[] {
  return [...values].sort((a, b) => {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    if (typeof a === 'number') return -1;
    if (typeof b === 'number') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * Every name the shared enums of `groups` ask for (`fold`): `ErrorBodyCode`
 * for a string field some group pins to two or more values, and
 * `ErrorBodyStatus404Or410` for every other inline enum a field lists
 * (`inlineEnumSets`). The fold holds these names while it gives the names
 * that spell components, which come after every other name (#792). It may
 * hold one more than the enums take: an enum the document shares, or the
 * enum of a group a component takes later, asks for none.
 */
function enumNamesToCome(
  groups: ReadonlyArray<readonly [string, Model[]]>,
  pinnedByKey: ReadonlyMap<string, ReadonlyMap<string, PinnedValues>>,
  absorbed: ReadonlySet<string>,
): Set<string> {
  const names = new Set<string>();
  for (const [key] of groups) {
    if (absorbed.has(key)) continue;
    for (const [field, { values }] of pinnedByKey.get(key)!) {
      if (values.size >= 2) names.add(`${ERROR_BODY_BASE}${toPascalCase(field)}`);
    }
  }
  for (const [field, sets] of inlineEnumSets(groups, pinnedByKey, absorbed)) {
    for (const { values } of sets.values())
      names.add(`${ERROR_BODY_BASE}${enumValuesToken(toPascalCase(field), values)}`);
  }
  return names;
}

/** One value set an inline enum lists under a field, sorted (`sortedEnumValues`), and the groups whose field lists it. */
interface InlineEnumSet {
  values: (string | number)[];
  groups: Model[][];
}

/** A field and a value set as one key: `[404, 410]` and `[410, 404]` under `status` read as one, `[1]` and `["1"]` as two. */
function inlineEnumKey(field: string, values: readonly (string | number)[]): string {
  return JSON.stringify([field, sortedEnumValues(values)]);
}

/**
 * Every value set an inline enum lists under a field of a group to be
 * built — through a nullable wrapper, array items, map values and union
 * variants, on every member, since an optional field's type may differ by
 * member — by field name, each with the groups whose field lists it, less
 * the fields the string rule reads whole (`pinnedValues`), the groups a
 * component absorbs, and an enum that lists no value. The fields are sorted
 * by name and the sets by their values, so when two sets spell one name
 * with other members, which keeps it is the document's alone (#612).
 */
function inlineEnumSets(
  groups: ReadonlyArray<readonly [string, Model[]]>,
  pinnedByKey: ReadonlyMap<string, ReadonlyMap<string, PinnedValues>>,
  absorbed: ReadonlySet<string>,
): Map<string, Map<string, InlineEnumSet>> {
  const byField = new Map<string, Map<string, InlineEnumSet>>();
  for (const [key, members] of groups) {
    if (absorbed.has(key)) continue;
    const pinned = pinnedByKey.get(key)!;
    for (const member of members) {
      for (const field of member.fields) {
        if (pinned.has(field.name)) continue;
        walkTypeRef(field.type, {
          enum: (ref) => {
            if (!ref.values || ref.values.length === 0) return;
            const values = sortedEnumValues(ref.values);
            const sets = byField.get(field.name) ?? new Map<string, InlineEnumSet>();
            const setKey = JSON.stringify(values);
            const set = sets.get(setKey) ?? { values, groups: [] };
            if (!set.groups.includes(members)) set.groups.push(members);
            sets.set(setKey, set);
            byField.set(field.name, sets);
          },
        });
      }
    }
  }
  const byString = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]): number =>
    a < b ? -1 : a > b ? 1 : 0;
  return new Map(
    [...byField.entries()].sort(byString).map(([field, sets]) => [field, new Map([...sets.entries()].sort(byString))]),
  );
}

/**
 * `type` with every inline enum's values sorted (`sortedEnumValues`), and,
 * unless `keepNames`, without the names the parser minted them under, as a
 * new tree; a reference to a component enum, and every other type, is
 * returned as it is.
 */
function normalizeInlineEnums(type: TypeRef, keepNames: boolean): TypeRef {
  switch (type.kind) {
    case 'enum':
      if (!type.values) return type;
      return { kind: 'enum', name: keepNames ? type.name : '', values: sortedEnumValues(type.values) };
    case 'nullable':
      return { kind: 'nullable', inner: normalizeInlineEnums(type.inner, keepNames) };
    case 'array':
      return mapArrayChildren(type, (item) => normalizeInlineEnums(item, keepNames));
    case 'map':
      return { ...type, valueType: normalizeInlineEnums(type.valueType, keepNames) };
    case 'union':
      return { ...type, variants: type.variants.map((variant) => normalizeInlineEnums(variant, keepNames)) };
    default:
      return type;
  }
}

/**
 * The union of `types`, written as the parser writes a type list's: `null`
 * hoisted out of any member onto the whole, a member that is itself a plain
 * union spread into it, and one member standing alone. The union carries
 * `constraints`, the limits the field agreed on, since a spread member's
 * are left behind with it.
 */
function unionOf(types: readonly TypeRef[], constraints: Constraints | undefined): TypeRef {
  const nullable = types.some((type) => type.kind === 'nullable');
  const variants: TypeRef[] = [];
  const seen = new Set<string>();
  const add = (type: TypeRef): void => {
    const key = stableJson(type);
    if (seen.has(key)) return;
    seen.add(key);
    variants.push(type);
  };
  for (const type of types) {
    const inner = unwrapNullable(type);
    if (inner.kind === 'union' && !inner.discriminator && !inner.compositionKind) {
      for (const variant of inner.variants) add(variant);
    } else add(inner);
  }
  const union: TypeRef =
    variants.length === 1 ? variants[0] : { kind: 'union', variants, ...(constraints && { constraints }) };
  return nullable ? { kind: 'nullable', inner: union } : union;
}

/** `type` with every reference to a folded model repointed, as a new tree. */
function rewritten(type: TypeRef, renames: ReadonlyMap<string, string>): TypeRef {
  const copy = structuredClone(type);
  renameTypeRefModels(copy, renames);
  return simplifyType(copy);
}

/** `type` without the validation keywords it carries at its top level — through a nullable wrapper — as a new tree. */
function stripConstraints(type: TypeRef): TypeRef {
  switch (type.kind) {
    case 'nullable':
      return { kind: 'nullable', inner: stripConstraints(type.inner) };
    case 'primitive':
    case 'literal':
    case 'array':
    case 'map':
    case 'union': {
      if (type.constraints === undefined) return type;
      const { constraints: _constraints, ...rest } = type;
      return rest as TypeRef;
    }
    default:
      return type;
  }
}

/**
 * `type` as the merge reads a shape (#611): without the validation keywords
 * at any level — its own, its items', values', keys' and variants' — every
 * inline enum unnamed with its values sorted (`normalizeInlineEnums`), and
 * a union's variants sorted by this reading, as the model key sorts them
 * (`ModelKeys.type`), so that neither a limit nor the order the variants
 * are listed in tells two members apart; a new tree.
 */
function limitlessShape(type: TypeRef): TypeRef {
  switch (type.kind) {
    case 'nullable':
      return { kind: 'nullable', inner: limitlessShape(type.inner) };
    case 'enum':
      return normalizeInlineEnums(type, false);
    case 'array': {
      const { constraints: _constraints, ...rest } = type;
      return mapArrayChildren(rest, limitlessShape);
    }
    case 'map': {
      const { constraints: _constraints, keyType, ...rest } = type;
      return {
        ...rest,
        valueType: limitlessShape(type.valueType),
        ...(keyType && { keyType: limitlessShape(keyType) }),
      };
    }
    case 'union': {
      const { constraints: _constraints, ...rest } = type;
      const variants = type.variants
        .map((variant) => limitlessShape(variant))
        .map((variant) => ({ variant, key: stableJson(variant) }))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map(({ variant }) => variant);
      return { ...rest, variants };
    }
    default:
      return stripConstraints(type);
  }
}

/**
 * A union whose variants fold onto fewer models, with the duplicates dropped
 * and a lone survivor standing in for the union; a nullable, array or map
 * simplified inside. Any other type is returned as it is.
 */
function simplifyType(type: TypeRef): TypeRef {
  switch (type.kind) {
    case 'union': {
      const seen = new Set<string>();
      const variants: TypeRef[] = [];
      for (const variant of type.variants) {
        const simplifiedVariant = simplifyType(variant);
        const key = stableJson(simplifiedVariant);
        if (seen.has(key)) continue;
        seen.add(key);
        variants.push(simplifiedVariant);
      }
      if (variants.length === 1) return variants[0];
      if (variants.length === type.variants.length && variants.every((variant, i) => variant === type.variants[i])) {
        return type;
      }
      const union: UnionType = { ...type, variants };
      return union;
    }
    case 'nullable': {
      const inner = simplifyType(type.inner);
      return inner === type.inner ? type : { kind: 'nullable', inner };
    }
    case 'array':
      return mapArrayChildren(type, simplifyType);
    case 'map': {
      const valueType = simplifyType(type.valueType);
      return valueType === type.valueType ? type : { ...type, valueType };
    }
    default:
      return type;
  }
}

function unwrapNullable(type: TypeRef): TypeRef {
  return type.kind === 'nullable' ? unwrapNullable(type.inner) : type;
}

/** A plain string, a string literal, or an inline enum of strings: the shapes the pass reads as one. */
function isStringLike(type: TypeRef): boolean {
  if (type.kind === 'literal') return typeof type.value === 'string';
  if (type.kind === 'enum') return isStringValuedInlineEnum(type);
  return type.kind === 'primitive' && type.type === 'string' && !type.format;
}

function isStringValuedInlineEnum(type: EnumRef): boolean {
  return type.values !== undefined && type.values.length > 0 && type.values.every((value) => typeof value === 'string');
}

/** JSON with object keys sorted at every level, `undefined` members dropped. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, member]) => member !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return v;
  });
}
