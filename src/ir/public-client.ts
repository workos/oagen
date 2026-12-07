import type {
  ApiSpec,
  Extensions,
  Field,
  Model,
  Operation,
  Parameter,
  ParameterGroup,
  ParameterGroupVariant,
  RequestBodyContent,
  Service,
  TypeRef,
  UnionType,
} from './types.js';
import { collectModelTypeRefs, collectOperationTypeRefs, walkTypeRef } from './types.js';
import { pickRequestBodyContent } from './media-type.js';
import type { OperationHint, SplitHint } from './operation-hints.js';

/**
 * The Operation Object and Schema Object extension that marks public-client
 * surface. `x-public-client: true` on an operation means a client that holds
 * no API key may call it. On a request-body `oneOf` or `anyOf` variant it means the
 * operation may be called that way with that variant only; the operation's
 * other variants stay confidential. The parser keeps the key in the node's
 * `extensions`. The parser reads the key for one decision: a request body
 * that is one variant beside `null` stays a union of that variant when the
 * model of the variant carries the key (`loneVariantBesideNull`,
 * `keepMarkedPointerVariants`), so that the body has a variant for the
 * mark. Outside this module, nothing else in oagen reads it.
 */
export const PUBLIC_CLIENT_EXTENSION = 'x-public-client';

/**
 * The suffix of the request-only copy of a model. A run makes two kinds of
 * copy, and each is named `<Name>PublicClient`:
 *
 * - The stripped copy (`omitFields`). A request-body model that loses an
 *   omitted field but is also part of a response keeps its fields there,
 *   and the request references point at the copy.
 * - The narrowed copy. A union component that loses its unmarked variants
 *   for one request body, and that another reader reads as written, keeps
 *   its variants there, and the narrowed bodies refer to the copy. A model
 *   that such a body reaches and that refers to the component is copied in
 *   the same way, and its copy refers to the copy of the component.
 *
 * One model can need the two copies in one run. The narrowed copy
 * then keeps this suffix, and the stripped copy gets
 * `PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX` (`CopyNames` gives each name).
 */
export const PUBLIC_CLIENT_COPY_SUFFIX = 'PublicClient';

/**
 * The suffix of the stripped copy of a model, when the models hold the
 * narrowed copy of that model: `<Name>PublicClientAllVariants`. This run
 * made that narrowed copy, or an earlier run made it (`narrowedCopiesIn`).
 * For a union component, the copy has every variant of the component,
 * without the omitted fields. For each other model, the copy refers to the
 * component with every variant.
 *
 * Example: `Grant` is `oneOf: [PasswordGrant, CodeGrant]`, and only
 * `CodeGrant` carries the mark. `POST /token` carries the mark itself and
 * sends `Grant`. `POST /token/exchange` is kept through `CodeGrant`, sends
 * `Grant` and returns `Grant`. With `omitFields: ['client_secret']` the run
 * gives three models:
 *
 * - `Grant`, as written, for the response;
 * - `GrantPublicClientAllVariants`, with the two variants and no
 *   `client_secret`, for the body of `POST /token`;
 * - `GrantPublicClient`, with `CodeGrant` only and no `client_secret`, for
 *   the body of `POST /token/exchange`.
 */
export const PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX = `${PUBLIC_CLIENT_COPY_SUFFIX}AllVariants`;

/** Whether an IR node carries `x-public-client: true`. */
export function isPublicClient(node: { extensions?: Extensions } | undefined): boolean {
  return node?.extensions?.[PUBLIC_CLIENT_EXTENSION] === true;
}

export interface PublicClientOptions {
  /**
   * Wire names of request-body fields a public client must never send
   * (`client_secret`, for example). They are removed from the request-body
   * models of every kept operation, from the bases those models extend,
   * from the members of its body groups (`Operation.parameterGroups`), and
   * from the `defaults`, `inferFromClient`, `exposedParams` and
   * `optionalParams` of its hints, so no emitter writes a method that reads
   * them from the client configuration or sends them. A model a response
   * also uses is copied first, so the response keeps its fields. The copy is
   * named `<Name>PublicClient` (see `PUBLIC_CLIENT_COPY_SUFFIX`). It is named
   * `<Name>PublicClientAllVariants` when the models also hold the copy of
   * the model that the narrowed bodies read (see
   * `PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX`).
   *
   * A run over a narrowed surface can have more names than the run that
   * made the surface. The result is then the result of one run with the
   * names of the two runs.
   */
  omitFields?: string[];
}

export interface PublicClientSurface {
  /** The spec narrowed to the public-client operations, their services and bodies. Webhooks are dropped. */
  spec: ApiSpec;
  /** The hints, with split wrappers, defaults and client-inferred fields narrowed to match. */
  operationHints?: Record<string, OperationHint>;
}

/**
 * Narrow a spec and its operation hints to the public-client surface.
 *
 * An operation is kept when it carries `x-public-client: true`, or when its
 * request body is a union (a `oneOf`, an `anyOf`, a `type` list) in at least one of its media types — written
 * inline, or as a `$ref` to a union component, under a `nullable` wrapper
 * or not — and at least one variant model carries it. A `$ref` to a model
 * that composes a union is a `$ref` to that union (`unionComponentOf`): an
 * alias (`Alias: { $ref: NewPet }`), a component that adds a property or a
 * base to a union component, and a component that the parser reads as an
 * object model with a discriminator mapping (`allOf: [{ $ref: Base }, {
 * oneOf: [...] }]`, for example). `null` is not a variant: one
 * marked variant beside `null` (`oneOf: [{ $ref: Dog }, { type: 'null' }]`)
 * is a union of that variant under a `nullable` wrapper, because the parser
 * does not collapse such a wrapper. An operation that
 * carries the mark itself keeps its body as written, with every variant, in
 * every media type.
 *
 * An operation kept through its variants gets each media type narrowed by
 * its own marks (`narrowBodies`). The media type that `requestBody` was
 * read from follows the same rule as each other media type:
 *
 * - A union keeps only the variants that carry the mark, and a `split` hint
 *   keeps only the wrappers that target them.
 * - A media type whose union keeps no variant is dropped. The run does not
 *   narrow or copy the component of a dropped media type.
 * - A media type whose body is not a union stays. It has no variant to
 *   remove. A reference from it to a component that another media type of
 *   the operation sends reads the marked variants only (`BodyViews`).
 *
 * When the run drops the media type that `requestBody` was read from,
 * `requestBody`, `requestBodyEncoding` and `requestBodyContentType` are
 * read from the media types that stay. The pick is the one that the parser
 * makes for a document that declares only those media types
 * (`pickRequestBodyMediaType`). For example, a body with
 * `application/json: oneOf [Cat, Bird]` and
 * `application/x-www-form-urlencoded: oneOf [Dog, Bird]`, where only `Dog`
 * carries the mark, becomes the form body `(Dog)`.
 * `requestBodyDescription` is then the doc text of that form body
 * (`RequestBodyContent.description`).
 *
 * The parser reads two more properties of an operation from the body that
 * `requestBody` is read from. In an operation kept through its variants
 * they follow the narrowed body too (`narrowBodyReaders`):
 *
 * - `parameterGroups`. A group of `x-mutually-exclusive-body-groups` names
 *   fields of the body. A member stays only when the body that
 *   `requestBody` is read from has a field of its name, and it has the type
 *   that the narrowed body gives it. A variant of the group that needs a
 *   member that leaves leaves too, and a group without a variant leaves.
 *   For example, the body `oneOf [Dog, Cat]` has the group
 *   `pet: { dog: [breed], cat: [indoor] }`, and only `Dog` carries the
 *   mark. The body becomes `Dog`, and the group becomes
 *   `pet: { dog: [breed] }`. A changed group gets a wrapper name of its own
 *   when a group of the surface with the same wrapper name has other
 *   members (`separateChangedGroups`).
 * - `bodyOwnedQueryParams`. A query parameter that the body owned goes
 *   back to `queryParams` when the narrowed body has no field of its name
 *   (`releaseBodyOwnedQueryParams`). That occurs when the run drops the
 *   media type that `requestBody` was read from. A parameter with a name of
 *   `omitFields` never goes back.
 *
 * So each group has the variants and the members that it has on the surface
 * of the same document with the unmarked variants deleted by hand from the
 * body. An operation that carries the mark itself keeps the two properties
 * as written.
 *
 * A body kept through its variants reads each model as its operation reads
 * it when it is the only kept operation of the document (`BodyViews`). A
 * union component that the body sends has its marked variants only, at each
 * reference that the body reaches: in the body itself, in a field of a
 * variant that stays, in a base, in the items of an array body. So the body
 * reaches no variant of such a component that does not carry the mark.
 *
 * A model can have a reader that takes no narrowing
 * (`namesReadAsWritten`): the body of an operation that carries the mark
 * itself; a parameter, a response, an error, a header or a callback of a
 * kept operation; a model one of those reaches. That reader keeps the model
 * as written, and the narrowed bodies refer to a copy named
 * `<Name>PublicClient`. The copy of a union component has the marked
 * variants only. The copy of each other model refers to the copies: a
 * variant `Dog` with a field `friend: NewPet` gets the copy
 * `DogPublicClient` with `friend: NewPetPublicClient`. A model that only
 * narrowed bodies read is changed in place.
 *
 * A model has one such copy. When two operations kept through their
 * variants need two different copies of one model, the two read the models
 * together: each of them narrows each component that one of them sends
 * (the limit of `BodyViews`).
 *
 * A service with no kept operation is dropped, as are the document's
 * webhooks: a public client receives none. The models and enums are left in
 * place; the engine prunes them to the ones the kept operations reach, as it
 * does in every run.
 *
 * `omitFields` names the request-body fields a public client never sends.
 * A body model that loses a field and that a response also uses is copied,
 * and the bodies refer to the copy. The copy is named `<Name>PublicClient`
 * too, with one exception: when the models hold a narrowed copy of the same
 * model, the narrowed copy keeps that name, and the copy of the model as
 * written is named `<Name>PublicClientAllVariants`.
 * Each name comes from the name of the model and from the kinds of copy
 * that the surface needs of it (`CopyNames`), not from the order of the
 * document. A member of a group of `x-mutually-exclusive-body-groups` with
 * an omitted name leaves the group, in each kept operation
 * (`omitGroupMembers`). A group that changes in that way gets a wrapper
 * name of its own by the rule of pass 2 (`separateChangedGroups`).
 *
 * The run stops when a copy needs a name that a type of the document has:
 * a model or an enum (`documentTypeNames`). The message gives the model
 * that needs the copy, the name, and the kind of the type that has it.
 *
 * The result is stable: narrowing a narrowed surface again, with the same
 * options, changes nothing.
 *
 * `spec` can be a surface that an earlier run narrowed, and this run can
 * have more names in `omitFields` than that run. The result is then the
 * result of one run with the names of the two runs. For example,
 * `narrow(narrow(spec, {}), { omitFields })` is
 * `narrow(spec, { omitFields })`: the same models in the same order, the
 * same bodies and the same hints. For that, pass 3 reads the narrowed
 * copies from the models (`narrowedCopiesIn`), not from what pass 2 of this
 * run did. Thus a copy `<Name>PublicClient` that an earlier run made is not
 * a name that stops the run: the copy of `<Name>` without the omitted
 * fields gets the second name, and the two lose the omitted fields as in
 * one run. A model of the document with that name and with other content
 * stops the run, as before.
 *
 * One property does not follow that rule. A run without a name in
 * `omitFields` can move a query parameter of that name back to
 * `queryParams` (`releaseBodyOwnedQueryParams`). A later run cannot tell
 * that parameter from a query parameter that no body owns, so the
 * parameter stays in `queryParams`. To keep such a parameter out of the
 * URL, give each name of `omitFields` to the run that narrows the full
 * spec.
 */
export function toPublicClientSurface(
  spec: ApiSpec,
  hints: Record<string, OperationHint> | undefined,
  options: PublicClientOptions = {},
): PublicClientSurface {
  const omit = new Set(options.omitFields ?? []);
  const modelsByName = new Map(spec.models.map((m) => [m.name, m]));
  const publicModels = new Set(spec.models.filter((m) => isPublicClient(m)).map((m) => m.name));
  let nextHints: Record<string, OperationHint> | undefined = hints ? { ...hints } : undefined;

  // Pass 1: which operations are kept. An unmarked operation is kept when
  // the union that its body is has a marked variant in at least one media
  // type: the one `requestBody` was read from, or another. The hint keeps
  // the wrappers that target a marked variant of any of its media types,
  // since each entry is narrowed by its own marks in pass 2.
  const markedVariantsOf = (ref: TypeRef | undefined): string[] => {
    const union = bodyUnionOf(ref, modelsByName);
    return union ? modelNamesOf(union.variants).filter((name) => publicModels.has(name)) : [];
  };
  const keptByService: { service: Service; kept: KeptOperation[] }[] = [];
  for (const service of spec.services) {
    const kept: KeptOperation[] = [];
    for (const op of service.operations) {
      const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
      let variantNames: Set<string> | undefined;
      if (!isPublicClient(op)) {
        variantNames = new Set(bodyTypeRefsOf(op).flatMap(markedVariantsOf));
        if (variantNames.size === 0) continue;
      }
      const hint = hints?.[key];
      if (nextHints && hint) nextHints[key] = narrowHint(hint, variantNames, omit);
      kept.push({ op, variantNames });
    }
    if (kept.length > 0) keptByService.push({ service, kept });
  }

  // Pass 2: narrow the unions, in every media type of every body kept
  // through its variants, and drop each media type that keeps no variant
  // (`narrowBodies`). The body of an operation marked as a whole is not
  // narrowed. A union component that a narrowed body sends then has its
  // marked variants only at each reference that the body reaches, not only
  // in the body itself (`BodyViews`). A model that a reader of the kept
  // surface reads as written (`namesReadAsWritten`) is copied: the narrowed
  // bodies refer to the copy, and that reader keeps the model as written. A
  // model that only narrowed bodies read is changed in place.
  const copyNames = new CopyNames(documentTypeNames(spec));
  const views = new BodyViews(modelsByName, publicModels);
  const bodiesByService = keptByService.map(({ service, kept }) => ({
    service,
    operations: kept.map((k) => {
      if (!k.variantNames) return { kept: k, op: k.op, view: undefined };
      const op = narrowBodies(k.op, views);
      return { kept: k, op, view: views.viewOf(op) };
    }),
  }));
  const readAsWritten = namesReadAsWritten(
    keptByService.flatMap(({ kept }) => kept),
    modelsByName,
  );
  let models = views.apply(spec.models, readAsWritten, copyNames);

  // Each narrowed body now refers to the models as its view reads them, and
  // a `split` wrapper targets the variant that the body has. The parser
  // reads two more properties of an operation from the body that
  // `requestBody` is read from: the members of its body groups, and the
  // query parameters that the body owns. In an operation kept through its
  // variants they follow the narrowed body (`narrowBodyReaders`). The models
  // of the result are complete here, so the run reads each variant as the
  // narrowed bodies read it.
  const narrowedModels = new Map(models.map((m) => [m.name, m]));
  const groupChanges: GroupChanges = new Map();
  // Each entry of each body kept through its variants, as the surface has it.
  const narrowedEntries: TypeRef[] = [];
  let services: Service[] = bodiesByService.map(({ service, operations }) => ({
    ...service,
    operations: operations.map(({ kept, op, view }) => {
      if (!view) return op;
      const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
      const hint = nextHints?.[key];
      if (nextHints && hint) nextHints[key] = renameSplitTargets(hint, view.renames);
      const body = renameBodyRefs(op, (ref) => renameEntryRef(renameRef(ref, view.renames, true), view.sentAsWritten));
      narrowedEntries.push(...bodyTypeRefsOf(body));
      return narrowBodyReaders(kept.op, body, modelsByName, narrowedModels, view.renames, groupChanges, omit);
    }),
  }));
  services = separateChangedGroups(services, groupChanges);

  // Pass 3: the fields a public client never sends. A body model that a
  // response also uses is copied and the copy is stripped. Pass 2 and this
  // pass can each need a copy of one union component, so they ask one
  // `CopyNames` for the names. This pass reads the narrowed copies from the
  // models (`narrowedCopiesIn`): those that pass 2 made, and those that an
  // earlier run made when `spec` is a narrowed surface.
  if (omit.size > 0) {
    const current = new Map(models.map((m) => [m.name, m]));
    // Each body model, and whether a body names it as a variant in some place.
    const bodyModelNames = new Map<string, boolean>();
    for (const service of services) {
      for (const op of service.operations) {
        for (const { name, asVariant } of bodyModelNamesOf(op, current)) {
          bodyModelNames.set(name, asVariant || bodyModelNames.get(name) === true);
        }
      }
    }
    if (bodyModelNames.size > 0) {
      const stripped = stripOmittedFields(
        models,
        bodyModelNames,
        omit,
        responseReachableNames(services, models),
        copyNames,
        narrowedCopiesIn(models, narrowedEntries, readAsWritten, publicModels),
      );
      models = stripped.models;
      if (stripped.renames.size > 0) {
        services = services.map((s) => ({
          ...s,
          operations: s.operations.map((op) => renameBodyRefs(op, (ref) => renameRef(ref, stripped.renames))),
        }));
        if (nextHints) nextHints = renameHintTargets(nextHints, stripped.renames);
      }
    }
    // A member of a body group is a field of the body, so an omitted field
    // leaves the groups of each kept operation too. Each body group loses
    // the same names. A group of parameters loses none, so a body group
    // that had its wrapper name gets a name of its own.
    const omitChanges: GroupChanges = new Map();
    services = services.map((s) => ({
      ...s,
      operations: s.operations.map((op) => omitGroupMembers(op, omit, omitChanges)),
    }));
    services = separateChangedGroups(services, omitChanges);
  }

  const { webhooks: _webhooks, ...rest } = spec;
  return { spec: { ...rest, services, models }, operationHints: nextHints };
}

// ---------------------------------------------------------------------------
// Body shapes
// ---------------------------------------------------------------------------

/** An operation of the public-client surface. */
interface KeptOperation {
  op: Operation;
  /**
   * The marked variant names across every media type, for an operation kept
   * through its body. Absent for an operation marked as a whole, which keeps
   * its body as written.
   */
  variantNames?: Set<string>;
}

interface BodyUnion {
  variants: TypeRef[];
  /** The union written inline in the operation. */
  inline?: UnionType;
  /** The union component the body refers to. */
  named?: Model;
}

function unwrapNullable(ref: TypeRef): TypeRef {
  return ref.kind === 'nullable' ? unwrapNullable(ref.inner) : ref;
}

/**
 * The union a request body is (a `oneOf`, an `anyOf`, a `type` list), through a `nullable` wrapper and a `$ref`
 * to a union component. A `$ref` to a model that composes a union is a
 * `$ref` to that union (`unionComponentOf`): an alias of a union
 * component, or a component that the parser reads as an object model with
 * a discriminator mapping. `named` is then the model that has the
 * variants. A union with no variant is a union too: a
 * component that is `oneOf: []`, for example. The result is `undefined` for
 * a body that is not a union: an object, an array, a primitive.
 */
function bodyUnionOf(ref: TypeRef | undefined, modelsByName: ReadonlyMap<string, Model>): BodyUnion | undefined {
  if (!ref) return undefined;
  const inner = unwrapNullable(ref);
  if (inner.kind === 'union') return { variants: inner.variants, inline: inner };
  if (inner.kind === 'model') {
    const component = unionComponentOf(inner.name, modelsByName);
    if (component) return { variants: component.variants, named: component.union };
  }
  return undefined;
}

/** A union component as the run reads it: by its own name, or by the name of a model that composes it (`unionComponentOf`). */
interface UnionComponent {
  /** The model that has the variants: in `variants`, or in its discriminator mapping only (`unionVariantsOf`). */
  union: Model;
  /** The variants of `union`. */
  variants: TypeRef[];
  /** The models that lead to `union` through their bases, from the model that the caller named. Empty when that model is `union`. */
  aliases: Model[];
}

/**
 * The variants of a model that is a union by itself, or `undefined` for a
 * model that is none. The IR has two such models:
 *
 * - A union component: a model with `variants`.
 * - A model with a `discriminator` and without `variants`. The parser
 *   gives that model for a component that composes a union with other
 *   members: `allOf: [{ $ref: Base }, { oneOf: [...] }]`, `properties`
 *   beside the `oneOf`, a `oneOf` beside an `anyOf`. The model is an object
 *   model, and its mapping alone names the variants (`Model.discriminator`).
 *   So the variants are the models that the mapping names, each one time,
 *   in the order of the mapping.
 *
 * The parser gives the second model only when it finds a discriminator
 * mapping for the union: the `mapping` of the keyword, or one property that
 * each variant pins to a value. Without such a mapping, the parser gives
 * the model the properties of each variant as optional fields. The IR then
 * has no link from the model to the variants, and the model is not a union
 * for the run. A discriminator with an empty mapping names no variant, so
 * such a model is not a union either.
 */
function unionVariantsOf(model: Model): TypeRef[] | undefined {
  if (model.variants) return model.variants;
  const targets = [...new Set(Object.values(model.discriminator?.mapping ?? {}))];
  return targets.length > 0 ? targets.map((name): TypeRef => ({ kind: 'model', name })) : undefined;
}

/**
 * The union that the model named `name` composes, read from the IR alone:
 * the model itself when it is a union by itself (`unionVariantsOf`), or the
 * union that its bases lead to. `aliases` holds the models on the way.
 *
 * A model can lead to a union through its bases in three ways:
 *
 * - An alias: a component that is only a `$ref` to another component
 *   (`Alias: { $ref: NewPet }`), or an `allOf` of that one `$ref`. Text,
 *   flags, limits and `x-*` keys beside the reference do not change that.
 * - A component that adds to the union: `allOf: [{ $ref: NewPet }, {
 *   properties: { note } }]`, or `properties` beside that `allOf`.
 * - A component with a second base: `allOf: [{ $ref: Base }, { $ref:
 *   NewPet }]`.
 *
 * The parser gives each of them a model of its own, with the component
 * that it names among its `bases` and with no `variants`. That model has
 * the discriminator mapping of the union, or the properties of the
 * variants as optional fields. A value of the model is a value of one
 * variant, with the properties that the model adds. For example,
 * `Alias: { $ref: NewPet }` over `NewPet: oneOf [Dog, Cat]` gives
 * `Alias { bases: [NewPet] }`, and the body `$ref: Alias` has the variants
 * `Dog` and `Cat`.
 *
 * A base that leads to a union comes before the mapping of the model
 * itself: the mapping of such a model is a copy of the mapping of that
 * union. The walk follows each base, and a model can lead to an alias. It
 * does not read a model two times, so a chain that comes back to itself
 * gives `undefined`. A model with two bases that lead to two unions gives
 * `undefined` too: the run does not read a model that composes two unions
 * through its bases.
 *
 * The run reads the link from `Model.bases` only. The parser keeps the
 * base of an alias only while a variant of the union agrees with each field
 * of the alias. The alias of a union with a discriminator mapping has no
 * field of a variant, so it keeps its base. Without such a mapping, the
 * parser removes the base in some documents: when a variant requires a
 * property, for example, or when two variants declare one property with two
 * types. The parser gives no base for a union component with no variant
 * either. Such a model has no link to the union, and the run reads it as an
 * object model.
 *
 * This function says which union a model extends. It does not say that a
 * body which names the model is that union: `unionComponentOf` adds one
 * test for that. A view asks this function for each model that a narrowed
 * body reaches (`BodyViews.modelIn`): each model that extends a narrowed
 * union loses what the union loses, a variant that extends its own union
 * too.
 */
function unionBehind(name: string, models: ModelLookup, read: Set<string> = new Set()): UnionComponent | undefined {
  const model = models.get(name);
  if (!model) return undefined;
  if (model.variants) return { union: model, variants: model.variants, aliases: [] };
  if (read.has(name)) return undefined;
  read.add(name);
  let behind: UnionComponent | undefined;
  for (const base of modelNamesOf(model.bases ?? [])) {
    const found = unionBehind(base, models, read);
    if (!found) continue;
    if (behind && behind.union !== found.union) return undefined;
    behind ??= found;
  }
  if (behind) return { ...behind, aliases: [model, ...behind.aliases] };
  const variants = unionVariantsOf(model);
  return variants ? { union: model, variants, aliases: [] } : undefined;
}

/**
 * The union component that the model named `name` is, for a request body
 * that names the model: the model itself when it is a union by itself, or
 * the union that it composes through its bases (`unionBehind`). This is
 * the one function that says if a model is a union component. Each reader
 * of a body asks it: pass 1 for the marks, pass 2 for the bodies, their
 * views and the fields of a body (`bodyModelOf`), pass 3 for the body
 * models.
 *
 * So three kinds of model are a union for a body:
 *
 * - a union component (`NewPet: oneOf [Dog, Cat]`);
 * - an object model with a discriminator mapping: a component that
 *   composes an inline union with a base or with properties
 *   (`unionVariantsOf`). The variants are the models that its mapping
 *   names;
 * - a model that leads to one of the two through its bases: an alias, or a
 *   component that adds a property or a second base to the union.
 *
 * One model that leads to a union is not that union: a model that the
 * discriminator mapping of the union names. The mapping names the model of
 * each variant, so such a model is one variant. For example, `Pet` is
 * `oneOf [Dog, Cat]` with `mapping: { dog: Dog, cat: Cat }`, and `Dog` is
 * `allOf: [{ $ref: Pet }, { properties: { bark } }]`. The parser gives
 * `Dog` the base `Pet` and a copy of the mapping. A body `$ref: Dog` sends
 * a `Dog`, and never a `Cat`: it is not the union, and the mark of `Cat`
 * does not keep its operation. The same holds for a model that extends
 * such a variant, and for an object model whose own mapping names the
 * model itself. A union component (a model with `variants`) is always a
 * union.
 *
 * The IR does not tell a property that the component declares from a
 * property of a variant, when the parser gives the component the
 * properties of the variants as fields. `narrowAlias` says which fields
 * such a model keeps.
 */
function unionComponentOf(name: string, models: ModelLookup): UnionComponent | undefined {
  const found = unionBehind(name, models);
  if (!found) return undefined;
  const named = new Set(Object.values(found.union.discriminator?.mapping ?? {}));
  const onTheWay = found.union.variants ? found.aliases : [...found.aliases, found.union];
  return onTheWay.some((model) => named.has(model.name)) ? undefined : found;
}

/**
 * Whether variant `ref` of a union declares a field named `name`. A union
 * is read by its variants, as in `bodyHasField`: the own `fields` of a
 * union component can hold a field of a variant that left. Each other model
 * is read by its fields and by its bases: a model that leads to a union
 * with a discriminator mapping has no field of a variant, and the variants
 * of that union declare their fields. `read` gives the model of a name, as the reader reads
 * it. `done` holds the models that the walk read, so a model that refers to
 * itself ends.
 */
function declaresField(
  ref: TypeRef,
  name: string,
  read: (name: string) => Model | undefined,
  done: Set<string>,
): boolean {
  const inner = unwrapNullable(ref);
  if (inner.kind === 'union') return inner.variants.some((v) => declaresField(v, name, read, done));
  if (inner.kind !== 'model' || done.has(inner.name)) return false;
  done.add(inner.name);
  const model = read(inner.name);
  if (!model) return false;
  if (model.variants) return model.variants.some((v) => declaresField(v, name, read, done));
  return (
    model.fields.some((f) => f.name === name) || (model.bases ?? []).some((b) => declaresField(b, name, read, done))
  );
}

/**
 * Model `alias`, which leads to the union `union` through its bases
 * (`unionBehind`), for a reader that reads the union as `narrowed`: with
 * its marked variants only. The model has what the parser copied from the
 * union, so it loses what the union loses:
 *
 * - The discriminator mapping loses each entry that names a model that
 *   `union` names and `narrowed` does not: a variant that left, or the
 *   target of a mapping entry that left (`narrowNamedUnion`).
 * - The fields lose those of the variants that left. The parser gives a
 *   model that leads to a union without a discriminator mapping the
 *   properties of each variant as optional fields. A field of a variant
 *   that left is not a field that the body can send.
 *
 * A field stays when one of these is true:
 *
 * - The model has the mapping of the union: `union` has its variants in
 *   its mapping only (`unionVariantsOf`), or an entry of the mapping of
 *   the model names a variant of `union`. The parser found a mapping for
 *   the union there, so the model has no property of a variant as a field.
 * - The field has `inheritedFrom`: it is the declaration of a base.
 * - No variant of `union` declares a field of its name (`declared`): the
 *   model adds the field to the union.
 * - A variant of `narrowed` declares a field of its name (`declares`).
 *
 * So a field leaves only when a variant that left declares it and no
 * variant that stays does. The IR does not tell a property that the
 * component declares from a property of a variant. Thus a property that
 * the component declares itself, with the name of a property of a variant
 * that left, leaves too, when the model has no mapping.
 *
 * A model loses nothing when its union loses nothing. Thus a second run,
 * which finds no variant to remove, changes no such model. `nameOf` gives
 * the name by which two references are compared. The result is `alias`
 * itself when nothing leaves.
 */
function narrowAlias(
  alias: Model,
  union: Model,
  narrowed: Model,
  declares: (field: string) => boolean,
  declared: (field: string) => boolean,
  nameOf: (name: string) => string = (name) => name,
): Model {
  const namesIn = (model: Model): string[] =>
    [...modelNamesOf(model.variants ?? []), ...Object.values(model.discriminator?.mapping ?? {})].map(nameOf);
  const written = new Set(namesIn(union));
  const stays = new Set(namesIn(narrowed));
  const left = new Set([...written].filter((name) => !stays.has(name)));
  const entries = Object.entries(alias.discriminator?.mapping ?? {});
  const mapping = entries.filter(([, target]) => !left.has(nameOf(target)));
  const hasMapping = !union.variants || entries.some(([, target]) => written.has(nameOf(target)));
  const fields = hasMapping
    ? alias.fields
    : alias.fields.filter((f) => f.inheritedFrom !== undefined || !declared(f.name) || declares(f.name));
  if (fields.length === alias.fields.length && mapping.length === entries.length) return alias;
  return {
    ...alias,
    fields,
    ...(alias.discriminator ? { discriminator: { ...alias.discriminator, mapping: Object.fromEntries(mapping) } } : {}),
  };
}

function variantModelName(ref: TypeRef): string | undefined {
  const inner = unwrapNullable(ref);
  return inner.kind === 'model' ? inner.name : undefined;
}

function modelNamesOf(refs: readonly TypeRef[]): string[] {
  return refs.map(variantModelName).filter((n): n is string => n !== undefined);
}

/** The type of every media type of an operation's request body: the primary entry first, then each `requestBodyContents` entry. */
function bodyTypeRefsOf(op: Operation): TypeRef[] {
  const contents = (op.requestBodyContents ?? []).map((c) => c.type);
  return op.requestBody ? [op.requestBody, ...contents] : contents;
}

/**
 * Every model a kept operation's request bodies name: direct, through a
 * union, or as a union component's variant. `asVariant` is `false` for a
 * model that a body entry is, and `true` for a variant. An entry that is a
 * union component through another model names the variants of that
 * component (`unionComponentOf`): an alias, or an object model that has
 * its variants in its mapping only.
 */
function bodyModelNamesOf(op: Operation, modelsByName: Map<string, Model>): { name: string; asVariant: boolean }[] {
  const names: { name: string; asVariant: boolean }[] = [];
  const variants = (refs: readonly TypeRef[]): void => {
    for (const name of modelNamesOf(refs)) names.push({ name, asVariant: true });
  };
  for (const ref of bodyTypeRefsOf(op)) {
    const inner = unwrapNullable(ref);
    if (inner.kind === 'union') {
      variants(inner.variants);
      continue;
    }
    if (inner.kind !== 'model') continue;
    names.push({ name: inner.name, asVariant: false });
    const component = unionComponentOf(inner.name, modelsByName);
    if (component) variants(component.variants);
  }
  return names;
}

/** The kind of a type of the document, as an error message names it. */
type DocumentTypeKind = 'a model' | 'an enum';

/**
 * The name of each type of the document, with the kind of the type that
 * has the name: the models and the enums of `spec`. A copy is a new model,
 * and it must not take one of these names.
 *
 * The two lists are one namespace of types. An emitter gets each named type
 * from one of the two (`generateModels`, `generateEnums`), and can write
 * the two into one namespace of the SDK. The parser reads the two lists as
 * one namespace too. For example, the inline enum of `Pet.kind` beside a
 * model `PetKind` gets the name `PetKind2`, and an inline model beside an
 * enum of its name gets another name too.
 *
 * The lists are read in full. The run leaves the models and the enums in
 * place, so a type that no kept operation reads is in the result too.
 *
 * A model and an enum can have one name: two components whose keys give
 * that one name, for example. The kind of such a name is the model.
 *
 * No other name of the document is in that namespace. A model can have the
 * name of a service or of a parameter group: the parser does not keep
 * those names apart. Thus a copy can have such a name too.
 */
function documentTypeNames(spec: ApiSpec): Map<string, DocumentTypeKind> {
  const names = new Map<string, DocumentTypeKind>();
  for (const e of spec.enums) names.set(e.name, 'an enum');
  for (const model of spec.models) names.set(model.name, 'a model');
  return names;
}

/**
 * The names of the request-only copies of one run. Pass 2 (`BodyViews`)
 * and pass 3 (`stripOmittedFields`) each ask it for the name of a copy, so
 * that the two kinds of copy of one model never get the same name:
 *
 * - The narrowed copy of a model is always `<Name>PublicClient`. That is
 *   the copy of a union component with the marked variants only. It is also
 *   the copy of a model that a narrowed body reaches and that refers to
 *   such a component: a variant with a field of the type of the component,
 *   for example.
 * - The stripped copy of a model loses the omitted fields only, so a union
 *   component keeps every variant. It is `<Name>PublicClient` too. It is
 *   `<Name>PublicClientAllVariants` when the models hold a narrowed copy of
 *   the same model (`narrowedCopiesIn`): pass 2 of this run made that copy,
 *   or an earlier run made it.
 *
 * Thus the second name is used only when the surface needs the two copies.
 * A body of the surface reaches each narrowed copy: pass 2 makes a copy
 * only for a body entry that stays (`narrowBodies`). A media type that the
 * run drops gets no copy, so it does not change the name of a stripped copy.
 *
 * Each name comes from the name of the model and from the copies that
 * the surface needs of it. The order of the paths, the components and the
 * operations does not change a name. Pass 2 narrows every body before
 * pass 3 asks for a name.
 *
 * The run stops when a copy needs a name that a type of the document has:
 * a model or an enum (`documentTypeNames`). Each copy name of the two
 * passes goes through that one check (`refuseDocumentName`), and the
 * message names the kind of the type that has the name. A copy that this
 * run made is not a type of the document. The narrowed copy that an
 * earlier run made has the first name of its model, so the stripped copy
 * of that model gets the second name, and the run does not stop.
 *
 * Two models of the result never have the same name. The two suffixes end
 * differently, so only the two copies of one component can get one name,
 * and the stripped copy of a component that has a narrowed copy takes the
 * second name. A copy does not have the name of an enum of the result
 * either: the run leaves the enums of the document as they are.
 */
class CopyNames {
  /** `documentTypes` holds the type names of the input (`documentTypeNames`), before the run adds a copy. */
  constructor(private readonly documentTypes: ReadonlyMap<string, DocumentTypeKind>) {}

  /**
   * The name of the copy of model `name` that the narrowed bodies read.
   * `sent` says that `name` is a union component that a narrowed body
   * sends: its copy has the marked variants only. Each other model is one
   * that such a body reaches and that reaches such a component: its copy
   * refers to the narrowed copies. The message of a taken name says which
   * of the two the model is.
   */
  narrowedCopyOf(name: string, sent: boolean): string {
    const copy = `${name}${PUBLIC_CLIENT_COPY_SUFFIX}`;
    this.refuseDocumentName(
      copy,
      sent
        ? `${name} is sent with its public variants only by one operation and read with every variant by another reader,`
        : `${name} reaches a component that one operation sends with its public variants only, and another reader reads ${name} as written,`,
    );
    return copy;
  }

  /**
   * The name of the copy of model `name` that loses the omitted fields
   * only. `narrowed` says that the models hold the narrowed copy of `name`
   * (`narrowedCopiesIn`): that copy has the first name.
   */
  strippedCopyOf(name: string, narrowed: boolean): string {
    const suffix = narrowed ? PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX : PUBLIC_CLIENT_COPY_SUFFIX;
    const copy = `${name}${suffix}`;
    this.refuseDocumentName(copy, `${name} is both request and response surface`);
    return copy;
  }

  /**
   * Stop the run when a type of the document is named `copy`: a model or an
   * enum. `why` says which model needs the copy, and for what. The message
   * names the kind of the type that has the name.
   */
  private refuseDocumentName(copy: string, why: string): void {
    const holder = this.documentTypes.get(copy);
    if (holder === undefined) return;
    throw new Error(`public-client: ${why} and would be copied as ${copy}, but ${holder} of that name already exists`);
  }
}

/**
 * How the bodies of one or more operations kept through their variants read
 * the models. The operations of one view send the same union components
 * with the marked variants only (`sent`).
 *
 * In a view, each component of `narrowed` has its marked variants only, at
 * each reference to it: in the body, in a field of a variant, in a base, in
 * a discriminator mapping. A model that leads to such a component through
 * its bases loses what the component loses (`BodyViews.modelIn`). Each
 * other model is as written. `narrowed` holds
 * the components of `sent`. Those are the models that the operation reads
 * when it is the only kept operation of the document: the run then narrows
 * each component of `sent` in place. `narrowed` holds more components only
 * for the limit of `BodyViews`.
 */
interface BodyView {
  /** The union components that a body entry of the view refers to: by name, or through a model that leads to one (`unionComponentOf`). */
  readonly sent: ReadonlySet<string>;
  /** The components of `sent` that a body entry of the view names. A component that each entry reaches through another model is not here. */
  readonly named: Set<string>;
  /** The union components that the view reads with their marked variants only: `sent`, or more (the limit of `BodyViews`). */
  narrowed: ReadonlySet<string>;
  /** The models that the body entries of the view name, after `narrowBodies`. */
  readonly roots: Set<string>;
  /** The models that the bodies of the view reach, each read as the view reads it. */
  reached: Set<string>;
  /**
   * The models that have a narrowed form in the view, each with the key of
   * that form: the components of `narrowed` that lose a variant and that
   * the model reaches in the view, with the aliases that change with them
   * (`BodyViews.changesIn`). Such a component reaches itself. Two
   * views read one form of a model when the two keys are equal. A component
   * of `named` that loses no variant, and that reaches no component that
   * does, has the key `LOSES_NO_VARIANT`.
   */
  forms: Map<string, string>;
  /** The name of the copy of each model that the view changes and that has a copy. Each reference of the view follows it. */
  renames: ReadonlyMap<string, string>;
  /**
   * The name of the copy of each component with the key `LOSES_NO_VARIANT`
   * that has a copy. Only a body entry that refers to the component follows
   * it: the copy has the content of the component, so each other reference
   * keeps the name of the component.
   */
  sentAsWritten: ReadonlyMap<string, string>;
}

/**
 * The key of the form of a component that a body entry names and that
 * loses no variant: each of its variants carries the mark. The form has
 * the content of the component, and it is a copy only for a reader of
 * `namesReadAsWritten`. An entry that names an alias of such a component
 * gets no such form: the alias and the component stay as written
 * (`BodyView.named`).
 */
const LOSES_NO_VARIANT = 'loses no variant';

/** No model has a copy. */
const NO_RENAMES: ReadonlyMap<string, string> = new Map();

/**
 * The narrowed copies that the models hold, as pass 3 (`omitFields`) reads
 * them: the copies of pass 2, from this run or from an earlier run
 * (`narrowedCopiesIn`). A run that follows no deeper reference has one
 * model in each place where a narrowed body now reads a copy, and pass 3
 * strips that one model for each body that reaches it. The two maps let
 * pass 3 keep that (`stripOmittedFields`), so that no body gets an omitted
 * field back because pass 2 made a copy.
 */
interface NarrowedCopies {
  /**
   * Each model with its narrowed copy, when the model and the copy are one
   * body model for pass 3: a body that names one of the two strips the two.
   * That is each copy but those of `entryCopies`.
   */
  paired: Map<string, string>;
  /**
   * Each copy of a union component that a body sends, when a reader of
   * `namesReadAsWritten` reads the component, with the name of the
   * component. The copy with the marked variants and the component with
   * every variant are two body models: a body entry that is the copy does
   * not name the component. Each other place that names the copy does: a
   * variant or a base of a body model. A run that follows no deeper
   * reference names the component with every variant there.
   */
  entryCopies: Map<string, string>;
}

/**
 * Gives each body kept through its variants the models that it reads when
 * its operation is the only kept operation of the document. The names of
 * the copies are the only difference.
 *
 * The rule is one closure. In the view of an operation (`BodyView`), a model
 * has a narrowed form when a body of the view reaches it and it reaches a
 * component that the view narrows. Such a component has a narrowed form
 * itself: its marked variants only. The narrowed form of each other model
 * refers to the narrowed forms. For example, the body is
 * `NewPet = oneOf [Dog, Cat]`, only `Dog` carries the mark, and `Dog` has a
 * field `friend: NewPet`. The body reaches `Dog`, and `Dog` reaches
 * `NewPet`. So `Dog` has a narrowed form, and its field `friend` reads
 * `NewPet` with `Dog` only. A model that reaches no such component is as
 * written in that view.
 *
 * Each model that has a narrowed form is then copied or changed in place
 * (`withNewForms`), by one question: does another reader read the model as
 * written? Such a reader is one of these:
 *
 * - a reader of `namesReadAsWritten`: a response, a parameter, the body of
 *   an operation marked as a whole;
 * - a body kept through its variants that reaches the model, and whose view
 *   reads it as written. For example, a field of a variant of that body
 *   refers to a union component that only another operation sends.
 *
 * With such a reader the model stays, and the narrowed form is a copy named
 * `<Name>PublicClient` (`CopyNames.narrowedCopyOf`). Without one, the
 * narrowed form takes the place of the model. Either way a model has one
 * narrowed form, and each body that reads that form shares it.
 *
 * The narrowed copy keeps the name `<Name>PublicClient` in every run. When
 * `omitFields` also needs a copy of the same model as written, that copy
 * takes the other name (`CopyNames.strippedCopyOf`).
 *
 * `narrowBodies` gives the views only the body entries that stay on the
 * surface. Thus a component that only a dropped media type sends is not
 * narrowed and gets no copy.
 *
 * A second run finds no variant to remove: each component that a body of
 * the result sends has its marked variants only. So the second run changes
 * no model, and the result is stable.
 *
 * The limit: a model has one narrowed form, because it has one copy name.
 * Two views can need two different narrowed forms of one model. For
 * example, `createPet` sends `NewPet`, `adoptPet` sends `NewPet` and `Toy`,
 * and `Dog` has a field of type `Toy`. Alone, `createPet` reads that field
 * with every variant of `Toy`, and `adoptPet` reads it with the marked
 * variants only: two forms of `NewPet`. Such views read the models
 * together (`settle`): each of them narrows each component that one of
 * them sends. So `createPet` reads `Toy` with its marked variants only too.
 * A body then reaches fewer variants than its operation reaches alone, and
 * never a variant without the mark of a component that it sends.
 */
class BodyViews {
  private readonly views = new Map<string, BodyView>();
  private readonly narrowedForms = new Map<string, Model>();
  /** The aliases of which `modelIn` builds the form at this time. */
  private readonly aliasesInWork = new Set<string>();

  constructor(
    private readonly byName: ReadonlyMap<string, Model>,
    readonly publicModels: Set<string>,
  ) {}

  /**
   * Whether a request-body entry of an operation kept through its variants
   * stays on the surface. A union stays when at least one of its variants
   * carries the mark. A union left with no variant is dropped, and so is a
   * union that has none. An entry that is not a union has no variant to
   * mark, and stays.
   */
  keepsEntry(ref: TypeRef): boolean {
    const union = bodyUnionOf(ref, this.byName);
    return union === undefined || markedVariants(union.variants, this.publicModels).length > 0;
  }

  /**
   * The view of operation `op`, whose body entries are those that
   * `narrowBodies` kept. An entry that refers to a union component sends
   * that component with its marked variants only. An entry that refers to
   * a model which is a union component through another model sends that
   * component too (`unionComponentOf`): an alias, for example. The
   * operations that send the same components share one view.
   */
  viewOf(op: Operation): BodyView {
    const entries = bodyTypeRefsOf(op);
    const sent = new Set<string>();
    const named = new Set<string>();
    for (const entry of entries) {
      const inner = unwrapNullable(entry);
      const component = inner.kind === 'model' ? unionComponentOf(inner.name, this.byName) : undefined;
      if (!component || component.variants.length === 0) continue;
      sent.add(component.union.name);
      if (component.aliases.length === 0) named.add(component.union.name);
    }
    const id = JSON.stringify([...sent].sort());
    let view = this.views.get(id);
    if (!view) {
      view = {
        sent,
        named: new Set(),
        narrowed: sent,
        roots: new Set(),
        reached: new Set(),
        forms: new Map(),
        renames: NO_RENAMES,
        sentAsWritten: NO_RENAMES,
      };
      this.views.set(id, view);
    }
    for (const name of named) view.named.add(name);
    for (const name of modelNamesIn(entries)) view.roots.add(name);
    return view;
  }

  /**
   * The model list with the narrowed form of each model that a view needs:
   * in place, or as a copy after the model. `readAsWritten` holds the
   * models that a reader outside the narrowed bodies reads
   * (`namesReadAsWritten`). The call also gives each view the names of its
   * copies (`BodyView.renames`).
   */
  apply(models: Model[], readAsWritten: ReadonlySet<string>, copyNames: CopyNames): Model[] {
    const views = [...this.views.values()];
    this.settle(views);

    // A model has one narrowed form (`settle`), so the first view that has
    // a form of it gives that form.
    const formIn = new Map<string, BodyView>();
    // A narrowed body is a reader as written of each model that it reaches
    // and that its view does not change.
    const readByBody = new Set<string>();
    for (const view of views) {
      for (const name of view.forms.keys()) if (!formIn.has(name)) formIn.set(name, view);
      for (const name of view.reached) if (!view.forms.has(name)) readByBody.add(name);
    }
    const changed = new Set(models.filter((m) => formIn.has(m.name)).map((m) => m.name));
    // A form with the content of its model needs no copy for such a body:
    // the two read the same thing.
    const shared = new Set(
      [...changed].filter(
        (name) =>
          readAsWritten.has(name) || (readByBody.has(name) && formIn.get(name)!.forms.get(name) !== LOSES_NO_VARIANT),
      ),
    );
    const isSent = (name: string): boolean => views.some((view) => view.sent.has(name));
    // The copies of a view: those of the models that it changes, or those
    // of the components that it sends as written.
    const copiesIn = (view: BodyView, renames: ReadonlyMap<string, string>, changes: boolean): Map<string, string> =>
      new Map(
        [...view.forms].flatMap(([name, key]): [string, string][] =>
          renames.has(name) && (key !== LOSES_NO_VARIANT) === changes ? [[name, renames.get(name)!]] : [],
        ),
      );
    const result = withNewForms(
      models,
      changed,
      shared,
      (name) => copyNames.narrowedCopyOf(name, isSent(name)),
      (model, renames) => {
        const view = formIn.get(model.name)!;
        return renameModelRefs(this.modelIn(view, model.name) ?? model, copiesIn(view, renames, true), true);
      },
    );
    for (const view of views) {
      view.renames = copiesIn(view, result.renames, true);
      view.sentAsWritten = copiesIn(view, result.renames, false);
    }
    return result.models;
  }

  /** Union component `name` with its marked variants only. */
  private narrowedForm(name: string): Model {
    let form = this.narrowedForms.get(name);
    if (!form) {
      form = narrowNamedUnion(this.byName.get(name)!, this.publicModels);
      this.narrowedForms.set(name, form);
    }
    return form;
  }

  /** Whether union component `name` loses a variant, or an entry of its discriminator mapping, when it is narrowed. */
  private losesVariant(name: string): boolean {
    const model = this.byName.get(name)!;
    const form = this.narrowedForm(name);
    const variants = (m: Model): number => (unionVariantsOf(m) ?? []).length;
    const entries = (m: Model): number => Object.keys(m.discriminator?.mapping ?? {}).length;
    return variants(form) !== variants(model) || entries(form) !== entries(model);
  }

  /**
   * Model `name` as `view` reads it. A component of `narrowed` has its
   * marked variants only. A model that leads to such a component through
   * its bases loses what the component loses (`narrowAlias`): an alias, a
   * component that adds a property or a base to the union, and a variant
   * that extends its own union (`unionBehind`). Each other model is as
   * written.
   *
   * A field of a variant stays in such a model when a variant that stays
   * declares it, and the view reads that variant too. A model that the
   * call reads again on that walk is read as written, so a union that names
   * its own alias as a variant ends.
   */
  private modelIn(view: BodyView, name: string): Model | undefined {
    if (view.narrowed.has(name)) return this.narrowedForm(name);
    const model = this.byName.get(name);
    if (!model || model.variants || this.aliasesInWork.has(name)) return model;
    const component = unionBehind(name, this.byName);
    if (!component || !view.narrowed.has(component.union.name)) return model;
    const narrowed = this.narrowedForm(component.union.name);
    const declaredIn = (variants: readonly TypeRef[], field: string, read: (other: string) => Model | undefined) =>
      variants.some((variant) => declaresField(variant, field, read, new Set()));
    this.aliasesInWork.add(name);
    try {
      return narrowAlias(
        model,
        component.union,
        narrowed,
        (field) => declaredIn(unionVariantsOf(narrowed) ?? [], field, (other) => this.modelIn(view, other)),
        (field) => declaredIn(component.variants, field, (other) => this.byName.get(other)),
      );
    } finally {
      this.aliasesInWork.delete(name);
    }
  }

  /**
   * Whether `view` reads model `name` in another form than the document
   * has, apart from the names of the copies: a component of `narrowed` that
   * loses a variant, or a model that leads to that component and loses a
   * field or an entry of its mapping with it.
   */
  private changesIn(view: BodyView, name: string): boolean {
    if (view.narrowed.has(name)) return this.losesVariant(name);
    return this.modelIn(view, name) !== this.byName.get(name);
  }

  /**
   * Fill `reached` and `forms` of a view. The walk reads each component of
   * `narrowed` with its marked variants only, so it does not reach a model
   * that only a variant that left refers to. It reads a model that leads
   * to such a component in the same way (`modelIn`).
   */
  private read(view: BodyView): void {
    const read = (name: string): Model | undefined => this.modelIn(view, name);
    const refs = new Map<string, string[]>();
    const refsOf = (name: string): string[] => {
      let names = refs.get(name);
      if (!names) {
        const model = read(name);
        names = model ? referencedModelNames(model) : [];
        refs.set(name, names);
      }
      return names;
    };
    view.reached = reachableModelNames(view.roots, read);
    const members = [...new Set([...view.narrowed, ...view.reached])]
      .filter((name) => this.changesIn(view, name))
      .sort();
    const reaching = members.map((member) => dependents(view.reached, (name) => name === member, refsOf));
    view.forms = new Map();
    for (const name of view.reached) {
      const key = members.filter((_, index) => reaching[index].has(name));
      if (key.length > 0) view.forms.set(name, JSON.stringify(key));
      else if (view.named.has(name)) view.forms.set(name, LOSES_NO_VARIANT);
    }
  }

  /**
   * Read each view, and make each model have one narrowed form (the limit
   * of `BodyViews`). Two views that have two different forms of one model
   * read the models together from then on: each of them narrows each
   * component that one of them narrows. The loop reads those views again,
   * and ends when no model has two forms. Each round joins two views or
   * more, so the loop ends.
   */
  private settle(views: BodyView[]): void {
    for (;;) {
      for (const view of views) this.read(view);
      const group = new Map<BodyView, BodyView>(views.map((view) => [view, view]));
      const groupOf = (view: BodyView): BodyView => {
        let top = view;
        while (group.get(top) !== top) top = group.get(top)!;
        return top;
      };
      const byForm = new Map<string, BodyView>();
      let joined = false;
      for (const view of views) {
        for (const [name, key] of view.forms) {
          const other = byForm.get(name);
          if (!other) byForm.set(name, view);
          else if (other.forms.get(name) !== key && groupOf(other) !== groupOf(view)) {
            group.set(groupOf(view), groupOf(other));
            joined = true;
          }
        }
      }
      if (!joined) return;
      for (const top of new Set(views.map(groupOf))) {
        const together = views.filter((view) => groupOf(view) === top);
        const narrowed = new Set(together.flatMap((view) => [...view.narrowed]));
        for (const view of together) view.narrowed = narrowed;
      }
    }
  }
}

/**
 * The operation with each media type of its request body narrowed to its
 * marked variants. One rule decides each entry (`BodyViews.keepsEntry`),
 * and the entry that `requestBody` was read from follows it as each other
 * entry does:
 *
 * - A union keeps the variants that carry the mark. The function narrows
 *   an inline union. An entry that refers to a union component keeps its
 *   reference: the view of the operation narrows the component
 *   (`BodyViews.viewOf`), at each reference that the bodies reach.
 * - A union left with no variant is dropped: the public client has no way
 *   to send it. The run does not narrow or copy its component, so the
 *   surface is the surface of the document without that media type.
 * - An entry that is not a union stays: the function does not change it.
 *
 * `requestBodyContentTypes` lists one media type per `requestBodyContents`
 * entry in the same order, so the two are filtered together.
 *
 * `requestBody` stays the entry it was read from while that entry stays,
 * and the two share one TypeRef. When that entry is dropped, `requestBody`,
 * `requestBodyEncoding` and `requestBodyContentType` are read from the
 * entries that stay (`primaryOf`). `requestBodyDescription` is read with
 * them (`descriptionOf`). An operation of which the parser read
 * no media type as `requestBody` has none after the run either: the run
 * only removes media types.
 */
function narrowBodies(op: Operation, views: BodyViews): Operation {
  const narrow = (ref: TypeRef): TypeRef | undefined =>
    views.keepsEntry(ref) ? narrowEntry(ref, views.publicModels) : undefined;
  const primary = op.requestBody && narrow(op.requestBody);
  const next: Operation = { ...op };
  // The media-type entries may carry the same union. The one `requestBody`
  // was read from must keep sharing its TypeRef, since the walkers tell it
  // apart from an alternate content by identity; an alternate is narrowed
  // by its own marks, whether it is written inline or refers to a component.
  if (op.requestBodyContents) {
    const kept = op.requestBodyContents.flatMap((content, index) => {
      const type = content.type === op.requestBody ? primary : narrow(content.type);
      return type === undefined ? [] : [{ index, content: { ...content, type } }];
    });
    next.requestBodyContents = kept.map(({ content }) => content);
    if (op.requestBodyContentTypes) {
      const types = op.requestBodyContentTypes;
      next.requestBodyContentTypes = kept.map(({ index }) => types[index]);
    }
  }
  if (primary !== undefined) return { ...next, requestBody: primary };
  if (op.requestBody === undefined) return next;
  // The entry that `requestBody` was read from is dropped.
  const kept = next.requestBodyContents ?? [];
  // In an IR of the parser, `requestBodyDescription` is the text of that
  // entry, so it is read again with the three other fields. An IR built
  // without `RequestBodyContent.description` has another text there, and
  // keeps it.
  const dropped = op.requestBodyContents?.find((content) => content.type === op.requestBody);
  if (dropped?.description === op.requestBodyDescription) {
    const description = descriptionOf(kept);
    if (description === undefined) delete next.requestBodyDescription;
    else next.requestBodyDescription = description;
  }
  const picked = primaryOf(kept);
  if (picked) return { ...next, ...picked };
  delete next.requestBody;
  delete next.requestBodyEncoding;
  delete next.requestBodyContentType;
  return next;
}

/**
 * The fields that say which media type the body of an operation is read
 * from, when its media types are `contents`: `requestBody`,
 * `requestBodyEncoding` and `requestBodyContentType`. The pick is the one
 * that the parser makes for a document that declares only those media
 * types (`pickRequestBodyMediaType`), and `requestBody` shares the TypeRef
 * of the picked entry. The result is `undefined` when the parser reads none
 * of the media types: the body is then carried in `requestBodyContents`
 * only, and the operation has none of the three fields.
 *
 * The parser reads a JSON entry or a form entry only when it declares a
 * schema, and each entry says if it does: by its type, or by
 * `RequestBodyContent.untypedSchema` when its schema gives the type
 * `unknown` (`{}`). So the pick reads such an entry, and does not read an
 * entry without a schema (`pickRequestBodyContent`).
 */
function primaryOf(
  contents: readonly RequestBodyContent[],
): Required<Pick<Operation, 'requestBody' | 'requestBodyEncoding' | 'requestBodyContentType'>> | undefined {
  const picked = pickRequestBodyContent(contents);
  if (!picked) return undefined;
  return {
    requestBody: picked.entry.type,
    requestBodyEncoding: picked.encoding,
    requestBodyContentType: picked.essence,
  };
}

/**
 * `requestBodyDescription` of an operation whose media types are
 * `contents`: the text that the parser gives for a document that declares
 * only those media types. That is the text of the entry that `requestBody`
 * is read from (`RequestBodyContent.description`). When the parser reads
 * none of the media types, the body has the text of the Request Body Object
 * only, and each entry has that text.
 */
function descriptionOf(contents: readonly RequestBodyContent[]): string | undefined {
  return (pickRequestBodyContent(contents)?.entry ?? contents[0])?.description;
}

/**
 * One request-body entry that stays (`BodyViews.keepsEntry`), narrowed
 * through its `nullable` layers. An inline union keeps exactly the variants
 * whose model carries the mark, so a bare string or an unmarked object is
 * dropped. An entry that refers to a union component keeps its reference:
 * the view of the operation narrows the component (`BodyViews.viewOf`), and
 * the reference then follows the copy, when the component has one
 * (`renameBodyRefs`). An entry that is not a union is left as it was.
 */
function narrowEntry(ref: TypeRef, publicModels: Set<string>): TypeRef {
  if (ref.kind === 'nullable') return { ...ref, inner: narrowEntry(ref.inner, publicModels) };
  if (ref.kind === 'union') return narrowUnion(ref, markedVariants(ref.variants, publicModels));
  return ref;
}

/** The variants whose model carries the mark, in order. */
function markedVariants(variants: readonly TypeRef[], publicModels: Set<string>): TypeRef[] {
  return variants.filter((v) => {
    const name = variantModelName(v);
    return name !== undefined && publicModels.has(name);
  });
}

function narrowUnion(union: UnionType, variants: TypeRef[]): UnionType {
  const next: UnionType = { ...union, variants };
  const disc = union.discriminator;
  if (disc?.mapping) {
    const kept = new Set(modelNamesOf(variants));
    const mapping = Object.fromEntries(Object.entries(disc.mapping).filter(([, name]) => kept.has(name)));
    next.discriminator = { ...disc, mapping };
  }
  return next;
}

/**
 * The union `model` with its marked variants only (`unionVariantsOf`). A
 * union component loses the other variants, and the mapping loses each
 * entry that names no variant that stays. An object model that has its
 * variants in its mapping only keeps the entries that name a marked model,
 * and gets no `variants`.
 */
function narrowNamedUnion(model: Model, publicModels: Set<string>): Model {
  const variants = markedVariants(unionVariantsOf(model) ?? [], publicModels);
  const next: Model = model.variants ? { ...model, variants } : { ...model };
  if (model.discriminator) {
    const kept = new Set(modelNamesOf(variants));
    const mapping = Object.fromEntries(
      Object.entries(model.discriminator.mapping).filter(([, name]) => kept.has(name)),
    );
    next.discriminator = { ...model.discriminator, mapping };
  }
  return next;
}

// ---------------------------------------------------------------------------
// What the parser reads from the body
// ---------------------------------------------------------------------------

/** The models of a spec by name: those of the document, or those of the result. */
type ModelLookup = ReadonlyMap<string, Model>;

/** A field that a variant of a body declares, with the name of the model that declares it. */
interface DeclaredField {
  owner: string;
  field: Field;
}

/** What a body says about a member of a body group (`narrowBodyGroups`). */
interface BodyFields {
  /** Whether the narrowed body has a field of that name (`bodyHasField`). */
  sends(name: string): boolean;
  /** The field that the parser read the member from, in the body of the document (`lastDeclaredField`). */
  was(name: string): DeclaredField | undefined;
  /** The field that the parser reads the member from, in the narrowed body. */
  now(name: string): DeclaredField | undefined;
  /** The name that model `name` of the document has in the narrowed body: the name of its copy, or its own name. */
  nameNow(name: string): string;
  /** `type` as the narrowed body names it: a model that has a copy there is named by that copy. */
  typeNow(type: TypeRef): TypeRef;
}

/**
 * The groups that one pass changed, each with the name of its operation and
 * with the changes as one text (`shapeChanges`). Two groups with the same
 * text got the same changes. A group that only got another doc text is not
 * in the map.
 */
type GroupChanges = Map<ParameterGroup, { operation: string; edits: string }>;

/**
 * The operation `op`, kept through its variants, with the two properties
 * that the parser reads from the body that `requestBody` is read from:
 *
 * - the members of the groups of `x-mutually-exclusive-body-groups`
 *   (`narrowBodyGroups`);
 * - the query parameters that the body owns
 *   (`releaseBodyOwnedQueryParams`).
 *
 * `written` is the operation of the document, and `op` is the same
 * operation after `narrowBodies`, with its body references on the copies
 * of its view. The parser read the two properties from the body of
 * `written`. They must be those of the body of `op`: that body can have
 * fewer variants, and it can be the body of another media type.
 * The run asks only the body of `op` which members stay. So the groups
 * are the same for the document and for the same document with the
 * unmarked variants deleted by hand from the body. `copies` gives the name
 * of each copy that the models of that body refer to (`BodyView.renames`).
 */
function narrowBodyReaders(
  written: Operation,
  op: Operation,
  documentModels: ModelLookup,
  narrowedModels: ModelLookup,
  copies: ReadonlyMap<string, string>,
  changes: GroupChanges,
  omit: ReadonlySet<string>,
): Operation {
  const groups = narrowBodyGroups(
    op,
    {
      sends: (name) => bodyHasField(op.requestBody, name, narrowedModels),
      was: (name) => lastDeclaredField(name, typedVariantsOf(written.requestBody, documentModels), documentModels),
      now: (name) => lastDeclaredField(name, typedVariantsOf(op.requestBody, narrowedModels), narrowedModels),
      nameNow: (name) => copies.get(name) ?? name,
      typeNow: (type) => renameRef(type, copies, true),
    },
    changes,
  );
  return releaseBodyOwnedQueryParams(
    groups,
    sharedFieldNames(written.requestBody, documentModels),
    sharedFieldNames(op.requestBody, narrowedModels),
    omit,
  );
}

/**
 * Whether a request body has a field named `name`: a field of its model,
 * or a field of a variant of the union that it is. A union component is
 * read by its variants: its own `fields` can hold a field of a variant
 * that left. A model that composes a union has its own fields too
 * (`BodyModel.own`). A body that is not a model or a union has no field, and an
 * operation without `requestBody` has none. A model on the path is not read
 * again, so a union that names itself ends.
 */
function bodyHasField(
  ref: TypeRef | undefined,
  name: string,
  models: ModelLookup,
  path: ReadonlySet<string> = new Set(),
): boolean {
  if (!ref) return false;
  const inner = unwrapNullable(ref);
  if (inner.kind === 'union') return inner.variants.some((v) => bodyHasField(v, name, models, path));
  if (inner.kind !== 'model') return false;
  const read = bodyModelOf(inner.name, models, path);
  if (!read) return false;
  if (!read.variants) return read.model.fields.some((f) => f.name === name);
  return read.own.some((f) => f.name === name) || read.variants.some((v) => bodyHasField(v, name, models, read.path));
}

/**
 * How a walk over a body reads one model: by its fields, or by the variants
 * of the union component that it is. `own` holds the fields that the models
 * of such a body have themselves, beside the fields of the variants.
 */
type BodyModel =
  | { model: Model; variants?: undefined }
  | { model: Model; variants: readonly TypeRef[]; path: ReadonlySet<string>; own: readonly Field[] };

/**
 * How a walk over a body reads the model named `name`. A union component
 * is read by its variants, and so is each other model that is a union for
 * a body (`unionComponentOf`): `model` is then the model that has the
 * variants, and `path` is the path of the walk with that model and the
 * models that lead to it. Each other model is read by its fields.
 *
 * A model that composes a union can add fields to it: `id` of
 * `allOf: [{ $ref: Base }, { oneOf: [...] }]`, for example. `own` holds
 * each field of the models that lead to the union, and of an object model
 * that has its variants in its mapping only. Each value of the body has a
 * place for a field that the model adds. A model without a mapping has the
 * properties of the variants as fields too, and the IR does not tell the
 * two apart (`narrowAlias`). So `own` can hold a field of one variant, and
 * it never lacks a field that the component declares itself: a field with
 * the name of a field of a variant, for example. The own `fields` of a
 * union component are not in `own`: they hold fields of the variants only,
 * and can hold a field of a variant that left.
 *
 * `path` holds the models that the walk is in. The result is `undefined`
 * for a model on the path, for a model that leads to a component on the
 * path, and for a name that has no model. Thus a union that names itself
 * ends, with or without an alias on the way.
 */
function bodyModelOf(name: string, models: ModelLookup, path: ReadonlySet<string>): BodyModel | undefined {
  if (path.has(name)) return undefined;
  const model = models.get(name);
  if (!model) return undefined;
  const component = unionComponentOf(name, models);
  if (!component) return { model };
  if (path.has(component.union.name)) return undefined;
  const names = [...component.aliases.map((alias) => alias.name), component.union.name];
  const holders = component.union.variants ? component.aliases : [...component.aliases, component.union];
  return {
    model: component.union,
    variants: component.variants,
    path: new Set([...path, ...names]),
    own: holders.flatMap((holder) => holder.fields),
  };
}

/**
 * The variants that the run reads the type of a member of a body group
 * from: the variants of a `oneOf` body. Two bodies give none, and their
 * members stay as the parser typed them:
 *
 * - An `anyOf` body. The parser does not read the branches of an `anyOf`
 *   for a group, and each member has the type `string`.
 * - A body that is not a union. The run does not narrow it.
 */
function typedVariantsOf(ref: TypeRef | undefined, models: ModelLookup): readonly TypeRef[] {
  const union = bodyUnionOf(ref, models);
  if (!union || (union.inline ?? union.named)?.compositionKind === 'anyOf') return [];
  return union.variants;
}

/**
 * The field named `name` that the variants of a body union declare, with the
 * model that declares it. The parser types a member of a body group from the
 * last `oneOf` branch that declares a property of its name: a later variant
 * comes after an earlier one, and the variants of a variant that is a union
 * itself come after that variant. This function reads the models in that
 * order. A union component is read by its variants, as in `bodyHasField`.
 * A model on the path is not read again.
 */
function lastDeclaredField(
  name: string,
  variants: readonly TypeRef[],
  models: ModelLookup,
  path: ReadonlySet<string> = new Set(),
): DeclaredField | undefined {
  let found: DeclaredField | undefined;
  for (const variant of variants) {
    const inner = unwrapNullable(variant);
    if (inner.kind === 'union') {
      found = lastDeclaredField(name, inner.variants, models, path) ?? found;
      continue;
    }
    if (inner.kind !== 'model') continue;
    const read = bodyModelOf(inner.name, models, path);
    if (!read) continue;
    if (read.variants) {
      found = lastDeclaredField(name, read.variants, models, read.path) ?? found;
      continue;
    }
    const field = read.model.fields.find((f) => f.name === name);
    if (field) found = { owner: read.model.name, field };
  }
  return found;
}

/**
 * The parameters that an operation lists in a location, as objects. The
 * parser puts those same objects into the variants of a group of
 * `x-mutually-exclusive-parameter-groups`. A member of a group of
 * `x-mutually-exclusive-body-groups` is an object of its own: it is a field
 * of the body, and no list holds it. So a member that is not in this set is
 * a field of the body.
 *
 * The name does not tell the two apart: a query parameter and a field of a
 * variant can have one name. An IR that does not share the objects has no
 * parameter in a group, and the run then reads each member as a field of
 * the body. An IR that was written to JSON and read again is such an IR.
 */
function listedParameters(op: Operation): Set<Parameter> {
  return new Set([
    ...op.pathParams,
    ...op.queryParams,
    ...(op.bodyOwnedQueryParams ?? []),
    ...op.headerParams,
    ...(op.cookieParams ?? []),
  ]);
}

/**
 * The operation with each variant of each of its groups given to `narrow`.
 * `narrow` returns the members that stay, or `undefined` for a variant that
 * leaves. A variant without a member leaves too. A variant keeps the
 * `optionalParameters` that name a member that stays. A group without a
 * variant leaves, and an operation without a group has no `parameterGroups`.
 * `changes` gets each group that stays with another shape (`shapeChanges`).
 */
function narrowGroups(
  op: Operation,
  narrow: (variant: ParameterGroupVariant) => Parameter[] | undefined,
  changes: GroupChanges,
): Operation {
  if (!op.parameterGroups) return op;
  let touched = false;
  const groups = op.parameterGroups.flatMap((group) => {
    const variants = group.variants.flatMap((variant): ParameterGroupVariant[] => {
      const members = narrow(variant);
      if (members === undefined || members.length === 0) return [];
      if (members.length === variant.parameters.length && members.every((m, i) => m === variant.parameters[i])) {
        return [variant];
      }
      const names = new Set(members.map((m) => m.name));
      const { optionalParameters, ...rest } = variant;
      const optional = (optionalParameters ?? []).filter((name) => names.has(name));
      return [{ ...rest, parameters: members, ...(optional.length > 0 ? { optionalParameters: optional } : {}) }];
    });
    if (variants.length === group.variants.length && variants.every((v, i) => v === group.variants[i])) return [group];
    touched = true;
    if (variants.length === 0) return [];
    const next: ParameterGroup = { ...group, variants };
    const edits = shapeChanges(group, next);
    if (edits.length > 0) changes.set(next, { operation: op.name, edits: JSON.stringify(edits) });
    return [next];
  });
  return touched ? { ...op, parameterGroups: groups.length > 0 ? groups : undefined } : op;
}

/**
 * What `next` lost or got, compared with the group `written` that it was
 * made from: each variant that left, each member that left a variant that
 * stays, and each member that has another type. Emitters write the type of
 * a group from these three, so two groups with the same members that get
 * the same changes still have the same members. The doc text of a member is
 * not in the list.
 */
function shapeChanges(written: ParameterGroup, next: ParameterGroup): unknown[] {
  const edits: unknown[] = [];
  for (const variant of written.variants) {
    const kept = next.variants.find((v) => v.name === variant.name);
    if (!kept) {
      edits.push(['variant', variant.name]);
      continue;
    }
    for (const member of variant.parameters) {
      const now = kept.parameters.find((p) => p.name === member.name);
      if (!now) edits.push(['member', variant.name, member.name]);
      else if (JSON.stringify(now.type) !== JSON.stringify(member.type)) {
        edits.push(['type', variant.name, member.name, now.type]);
      }
    }
  }
  return edits;
}

/**
 * The operation with the groups of `x-mutually-exclusive-body-groups` that
 * its narrowed body can send. A group of
 * `x-mutually-exclusive-parameter-groups` stays as written: its members are
 * parameters of the operation (`listedParameters`).
 *
 * A member that is a field of the body stays only when the body that
 * `requestBody` is read from has a field of its name (`BodyFields.sends`).
 * The members of one variant of a group go together. So a variant of the
 * group leaves with a member that leaves, unless `optionalParameters` names
 * that member.
 *
 * A member that stays has the type that the parser gives it for the
 * narrowed body. The parser reads a member from the last `oneOf` branch
 * that declares it (`lastDeclaredField`). When that is the model that the
 * parser read it from in the document, or the copy of that model, the
 * member stays as written. Only a model that its type names follows the
 * copy that the narrowed body reads (`BodyFields.typeNow`): a member
 * `friend: NewPet` of `Dog` becomes `friend: NewPetPublicClient`, as the
 * field of the variant does. When it is another model, the member gets the
 * type and the doc text of the field of that model. When the parser reads
 * the member from no branch of the narrowed body, the member stays as
 * written too.
 *
 * Example: the body is `oneOf: [Dog, Cat]`, only `Dog` carries the mark, and
 * the group `pet` has the variants `dog: [breed]` and `cat: [indoor]`. The
 * narrowed body is `Dog`, which has no field `indoor`. So the group `pet`
 * keeps `dog: [breed]` only.
 */
function narrowBodyGroups(op: Operation, body: BodyFields, changes: GroupChanges): Operation {
  const parameters = listedParameters(op);
  return narrowGroups(
    op,
    (variant) => {
      const optional = new Set(variant.optionalParameters ?? []);
      let complete = true;
      const members = variant.parameters.flatMap((member): Parameter[] => {
        if (parameters.has(member)) return [member];
        if (!body.sends(member.name)) {
          if (!optional.has(member.name)) complete = false;
          return [];
        }
        const to = body.now(member.name);
        if (!to) return [member];
        const from = body.was(member.name);
        if (from && body.nameNow(from.owner) === to.owner) {
          const type = body.typeNow(member.type);
          return [type === member.type ? member : { ...member, type }];
        }
        const sameType = JSON.stringify(member.type) === JSON.stringify(to.field.type);
        if (sameType && member.description === to.field.description) return [member];
        return [{ ...member, type: to.field.type, description: to.field.description }];
      });
      return complete ? members : undefined;
    },
    changes,
  );
}

/**
 * The wrapper names of the groups that one pass changed: pass 2, and then
 * pass 3. Emitters name the type of a group from `wrapperName`, and the
 * parser gives one wrapper name to the groups of two operations only when
 * the groups have the same members. That must hold on the surface too:
 *
 * - A changed group keeps its wrapper name when each group of the surface
 *   with that wrapper name got the same changes. The groups had the same
 *   members before, so they have the same members now.
 * - In each other case a group of another shape has that wrapper name: a
 *   group that the pass did not change, or a group that got other changes.
 *   In pass 2 the first one is the group of an operation marked as a
 *   whole, for example. In pass 3 it is a group of parameters, which keeps
 *   a member with an omitted name. The changed group then gets the wrapper
 *   name `<operation>_<group>`, the name that the parser gives to a group
 *   that differs from the group of another operation. When a group of the
 *   surface has that name already, the name gets a number: `_2`, `_3`.
 *
 * A group that the pass did not change keeps its wrapper name.
 */
function separateChangedGroups(services: Service[], changes: GroupChanges): Service[] {
  if (changes.size === 0) return services;
  const wrapperOf = (group: ParameterGroup): string => group.wrapperName ?? group.name;
  const byWrapper = new Map<string, ParameterGroup[]>();
  for (const service of services) {
    for (const op of service.operations) {
      for (const group of op.parameterGroups ?? []) {
        byWrapper.set(wrapperOf(group), [...(byWrapper.get(wrapperOf(group)) ?? []), group]);
      }
    }
  }
  const taken = new Set(byWrapper.keys());
  const renames = new Map<ParameterGroup, string>();
  for (const [group, { operation, edits }] of changes) {
    const sharers = byWrapper.get(wrapperOf(group)) ?? [];
    if (sharers.every((other) => changes.get(other)?.edits === edits)) continue;
    const base = `${operation}_${group.name}`;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
    taken.add(name);
    renames.set(group, name);
  }
  if (renames.size === 0) return services;
  const rename = (group: ParameterGroup): ParameterGroup => {
    const wrapperName = renames.get(group);
    return wrapperName === undefined ? group : { ...group, wrapperName };
  };
  return services.map((service) => ({
    ...service,
    operations: service.operations.map((op) =>
      op.parameterGroups?.some((group) => renames.has(group))
        ? { ...op, parameterGroups: op.parameterGroups.map(rename) }
        : op,
    ),
  }));
}

/**
 * The operation without the omitted fields in its body groups. A member of
 * a group of `x-mutually-exclusive-body-groups` is a field of the body, and
 * pass 3 removes an omitted field from each body model. So the member
 * leaves by its name, as an omitted name leaves `exposedParams` of a hint.
 * The variant stays with its other members, as a variant model stays
 * without the field. A parameter of the operation with that name stays: it
 * is not a field of the body (`listedParameters`).
 */
function omitGroupMembers(op: Operation, omit: Set<string>, changes: GroupChanges): Operation {
  const parameters = listedParameters(op);
  return narrowGroups(
    op,
    (variant) => variant.parameters.filter((member) => parameters.has(member) || !omit.has(member.name)),
    changes,
  );
}

/**
 * The names of the fields of a request body that each of its values can
 * have: the fields of a model, and for a union the fields that each of its
 * variants has. A union component is read by its variants: its own `fields`
 * hold the fields of some variants only. A model that composes a union has
 * its own fields too (`BodyModel.own`): each value has a place for a field
 * that the model adds to the union. A model on the path is not read again.
 *
 * The parser reads such names from the schema of the body, to find the
 * query parameters that the body owns (`Operation.bodyOwnedQueryParams`).
 * This set can hold more names than the parser reads. A model that is an
 * `allOf` with a `oneOf` member, for example, has the fields of each branch
 * of that `oneOf`, and the IR does not tell such a field from a property of
 * the model. The parser does not read a field of one branch as a field of
 * the body. So a name that is not in this set is not a name of the parser,
 * and a name that is in this set can be one or not.
 */
function sharedFieldNames(
  ref: TypeRef | undefined,
  models: ModelLookup,
  path: ReadonlySet<string> = new Set(),
): Set<string> {
  if (!ref) return new Set();
  const inner = unwrapNullable(ref);
  const inEach = (variants: readonly TypeRef[], on: ReadonlySet<string>): Set<string> => {
    let shared: Set<string> | undefined;
    for (const variant of variants) {
      const names = sharedFieldNames(variant, models, on);
      shared = shared ? new Set([...shared].filter((name) => names.has(name))) : names;
    }
    return shared ?? new Set();
  };
  if (inner.kind === 'union') return inEach(inner.variants, path);
  if (inner.kind !== 'model') return new Set();
  const read = bodyModelOf(inner.name, models, path);
  if (!read) return new Set();
  if (read.variants) return new Set([...read.own.map((f) => f.name), ...inEach(read.variants, read.path)]);
  return new Set(read.model.fields.map((f) => f.name));
}

/**
 * The operation with the query parameters that its body does not own now
 * back in `queryParams`. On a `POST`, `PUT` or `PATCH`, the parser moves a
 * query parameter to `bodyOwnedQueryParams` when each value of the body has
 * a place for a property of its name: the value then goes in the body only.
 * `wasOwned` holds the field names of the body that the parser read, and
 * `nowOwned` those of the narrowed body (`sharedFieldNames`).
 *
 * A parameter of `bodyOwnedQueryParams` whose name is in `wasOwned` and not
 * in `nowOwned` goes back to `queryParams`: the narrowed body has no field
 * for its value. That occurs when the run drops the media type that
 * `requestBody` was read from. Example: the JSON body `oneOf: [Cat, Bird]`
 * owns the query parameter `indoor`, and the run drops that body. The form
 * body `Dog` has no field `indoor`, so `indoor` is a query parameter again.
 * The two lists do not hold the place of a parameter in the document, so
 * the parameter goes to the end of `queryParams`.
 *
 * The run does not move a parameter in the other direction. A narrowed body
 * can own a query parameter that the full body did not own: `breed`, when
 * only `Dog` declares it and only `Dog` stays. But `nowOwned` can hold a
 * name that the parser does not read as a field of each value of the body
 * (`sharedFieldNames`), and a parameter that moves by error is not sent
 * in the URL. So such a parameter stays in `queryParams`, as the parser
 * wrote it.
 *
 * A parameter whose name is in `omit` (`omitFields`) never goes back. A
 * public client must not send that value, and an emitter does not write a
 * parameter of `bodyOwnedQueryParams` into the URL. Pass 3 removes an
 * omitted name from the body models and from the groups, not from
 * `queryParams`. So the parameter stays where the parser put it. Example:
 * the dropped JSON body owns the query parameter `client_secret`, and the
 * form body that stays has no such field. With
 * `omitFields: ['client_secret']`, `client_secret` stays in
 * `bodyOwnedQueryParams`.
 */
function releaseBodyOwnedQueryParams(
  op: Operation,
  wasOwned: Set<string>,
  nowOwned: Set<string>,
  omit: ReadonlySet<string>,
): Operation {
  const owned = op.bodyOwnedQueryParams ?? [];
  const released = owned.filter((p) => wasOwned.has(p.name) && !nowOwned.has(p.name) && !omit.has(p.name));
  if (released.length === 0) return op;
  const stillOwned = owned.filter((p) => !released.includes(p));
  return {
    ...op,
    queryParams: [...op.queryParams, ...released],
    bodyOwnedQueryParams: stillOwned.length > 0 ? stillOwned : undefined,
  };
}

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

function narrowHint(hint: OperationHint, keptVariantNames: Set<string> | undefined, omit: Set<string>): OperationHint {
  const next: OperationHint = { ...hint };
  if (hint.split) {
    next.split = hint.split
      .filter((s) => keptVariantNames === undefined || keptVariantNames.has(s.targetVariant))
      .map((s) => narrowSplit(s, omit));
  }
  if (hint.inferFromClient) next.inferFromClient = hint.inferFromClient.filter((f) => !omit.has(f));
  if (hint.defaults) next.defaults = withoutKeys(hint.defaults, omit);
  return next;
}

function narrowSplit(split: SplitHint, omit: Set<string>): SplitHint {
  const next: SplitHint = { ...split };
  if (split.inferFromClient) next.inferFromClient = split.inferFromClient.filter((f) => !omit.has(f));
  if (split.exposedParams) next.exposedParams = split.exposedParams.filter((f) => !omit.has(f));
  if (split.optionalParams) next.optionalParams = split.optionalParams.filter((f) => !omit.has(f));
  if (split.defaults) next.defaults = withoutKeys(split.defaults, omit);
  return next;
}

function withoutKeys<T>(record: Record<string, T>, omit: Set<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !omit.has(key)));
}

function renameHintTargets(
  hints: Record<string, OperationHint>,
  renames: ReadonlyMap<string, string>,
): Record<string, OperationHint> {
  return Object.fromEntries(Object.entries(hints).map(([key, hint]) => [key, renameSplitTargets(hint, renames)]));
}

/** The hint with each `split` wrapper on the copy of its target variant, when `renames` has one. */
function renameSplitTargets(hint: OperationHint, renames: ReadonlyMap<string, string>): OperationHint {
  if (!hint.split) return hint;
  return {
    ...hint,
    split: hint.split.map((s) => ({ ...s, targetVariant: renames.get(s.targetVariant) ?? s.targetVariant })),
  };
}

// ---------------------------------------------------------------------------
// Readers of a model
// ---------------------------------------------------------------------------

/**
 * Every type an operation refers to outside its request bodies: parameters,
 * responses, errors, pagination, headers and callbacks.
 */
function nonBodyTypeRefsOf(op: Operation): TypeRef[] {
  const { requestBody: _body, requestBodyContents: _contents, ...rest } = op;
  return collectOperationTypeRefs(rest as Operation);
}

/** Every model that `refs` name, at any depth of `nullable`, union, array and map wrapper. */
function modelNamesIn(refs: readonly TypeRef[]): string[] {
  const names: string[] = [];
  for (const ref of refs) walkTypeRef(ref, { model: (r) => names.push(r.name) });
  return names;
}

/** The models that `model` refers to: in its fields, its variants, its bases and its discriminator mapping. */
function referencedModelNames(model: Model): string[] {
  return [
    ...modelNamesIn([...collectModelTypeRefs(model), ...(model.bases ?? [])]),
    ...Object.values(model.discriminator?.mapping ?? {}),
  ];
}

/**
 * The models that `roots` reach: the models of those names and,
 * transitively, the fields, variants, bases and discriminator mappings of
 * those (`referencedModelNames`). `read` gives the model of a name, as the
 * reader reads it. A model that refers to itself, directly or through
 * another, is visited once.
 */
function reachableModelNames(roots: Iterable<string>, read: (name: string) => Model | undefined): Set<string> {
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (name: string): void => {
    if (reached.has(name)) return;
    reached.add(name);
    queue.push(name);
  };
  for (const name of roots) reach(name);
  while (queue.length > 0) {
    const model = read(queue.pop()!);
    if (model) for (const name of referencedModelNames(model)) reach(name);
  }
  return reached;
}

/**
 * The models of `closure` that `isSeed` names, and each model of `closure`
 * that refers to one of those, directly or through other models of
 * `closure`. `refsOf` gives the models that a model refers to. A model is
 * added once, so a model that refers to itself ends.
 *
 * Pass 2 asks which models reach a component that a body sends
 * (`BodyViews`), and pass 3 asks which body models change with a model
 * that declares an omitted field (`stripOmittedFields`).
 */
function dependents(
  closure: Iterable<string>,
  isSeed: (name: string) => boolean,
  refsOf: (name: string) => readonly string[],
): Set<string> {
  const found = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of closure) {
      if (found.has(name)) continue;
      if (isSeed(name) || refsOf(name).some((ref) => found.has(ref))) {
        found.add(name);
        changed = true;
      }
    }
  }
  return found;
}

/**
 * The one step that gives models a new form, for pass 2 and for pass 3.
 * Pass 2 gives a model the form that the narrowed bodies read
 * (`BodyViews`). Pass 3 gives a model the form without the omitted fields
 * (`stripOmittedFields`).
 *
 * `changed` holds the models that get a new form. A model of `shared` has a
 * reader that reads it as written. Such a model stays as it is, and its new
 * form is a copy that comes after it, with the name that `copyName` gives.
 * Each other model of `changed` gets its new form in place and keeps its
 * name. `rebuild` gives the new form of a model. It gets the name of each
 * copy (`renames`), so that a reference to a copied model can follow the
 * copy.
 */
function withNewForms(
  models: Model[],
  changed: ReadonlySet<string>,
  shared: ReadonlySet<string>,
  copyName: (name: string) => string,
  rebuild: (model: Model, renames: ReadonlyMap<string, string>) => Model,
): { models: Model[]; renames: Map<string, string> } {
  const renames = new Map<string, string>();
  for (const name of changed) {
    if (shared.has(name)) renames.set(name, copyName(name));
  }
  const out: Model[] = [];
  for (const model of models) {
    if (!changed.has(model.name)) {
      out.push(model);
      continue;
    }
    // A shared model stays as it was for its other readers; its copy follows it.
    if (renames.has(model.name)) out.push(model);
    out.push({ ...rebuild(model, renames), name: renames.get(model.name) ?? model.name });
  }
  return { models: out, renames };
}

/**
 * The models the kept operations reach through anything but a request body:
 * parameters, responses, errors, pagination, headers and callbacks, and
 * transitively the fields, variants, bases and discriminator mappings of
 * those. A request-body model in this set is shared with a response and
 * must not lose a field in place.
 */
function responseReachableNames(services: Service[], models: Model[]): Set<string> {
  const byName = new Map(models.map((m) => [m.name, m]));
  return reachableModelNames(
    modelNamesIn(services.flatMap((service) => service.operations.flatMap(nonBodyTypeRefsOf))),
    (name) => byName.get(name),
  );
}

/**
 * The models a reader of the kept surface reads as written, with every
 * variant. Such a reader is anything of a kept operation but a request body
 * (the roots of `responseReachableNames`), or the request body of an
 * operation marked as a whole, in every media type. The set holds the models
 * those readers name and, transitively, the fields, variants, bases and
 * discriminator mappings of those. A union component in this set must not
 * lose a variant in place.
 *
 * A body kept through its variants is not in this set. It reads a model as
 * its view reads it (`BodyViews`): a component that the body sends has the
 * marked variants only, and a model that reaches such a component refers to
 * that narrowed form. Such a body reads each other model as written, and
 * `BodyViews.apply` adds those models to the readers as written.
 *
 * The set holds models of `modelsByName` only. A reference to a model that
 * the document does not have reads no model. So the name of such a
 * reference does not make a copy of the run a model that a reader reads as
 * written (`narrowedCopiesIn`).
 */
function namesReadAsWritten(kept: readonly KeptOperation[], modelsByName: ReadonlyMap<string, Model>): Set<string> {
  const names = reachableModelNames(
    modelNamesIn(
      kept.flatMap(({ op, variantNames }) =>
        variantNames === undefined ? [...nonBodyTypeRefsOf(op), ...bodyTypeRefsOf(op)] : nonBodyTypeRefsOf(op),
      ),
    ),
    (name) => modelsByName.get(name),
  );
  return new Set([...names].filter((name) => modelsByName.has(name)));
}

// ---------------------------------------------------------------------------
// Omitted fields
// ---------------------------------------------------------------------------

/**
 * The narrowed copies that `models` hold (`NarrowedCopies`), read from the
 * models themselves. `models` are the models after pass 2. Pass 3 asks this
 * function in each run. Thus it reads a copy that an earlier run made as it
 * reads a copy that pass 2 of this run made.
 *
 * A model named `<Name>PublicClient` is the narrowed copy of the model
 * `<Name>` when these three statements are true:
 *
 * - Only bodies kept through their variants read it. One of those bodies
 *   reaches it (`narrowedEntries` holds the entries of those bodies), and
 *   no reader as written reads it (`readAsWritten`).
 * - It has the content of `<Name>`, with every variant or with the marked
 *   variants only (`narrowNamedUnion`). The copy of a model that leads to
 *   a union component has the content of the model, less what the
 *   component of the copy lost (`narrowAlias`).
 * - Each of its references names the model that `<Name>` names in that
 *   place, a copy suffix aside (`writtenNames`).
 *
 * That is the model that pass 2 makes for that name (`BodyViews.apply`). A
 * model of the document with that name and with other content is not a
 * copy, and `CopyNames` stops the run when a copy needs its name.
 *
 * Example: a run without `omitFields` gives `Grant` and
 * `GrantPublicClient = CodeGrant`. A second run, with `omitFields`, reads
 * the result of the first run. It finds `GrantPublicClient` here. So the
 * copy of `Grant` without the omitted fields is
 * `GrantPublicClientAllVariants`, as in one run with that option.
 */
function narrowedCopiesIn(
  models: readonly Model[],
  narrowedEntries: readonly TypeRef[],
  readAsWritten: ReadonlySet<string>,
  publicModels: Set<string>,
): NarrowedCopies {
  const copies: NarrowedCopies = { paired: new Map(), entryCopies: new Map() };
  const byName = new Map(models.map((m) => [m.name, m]));
  // Each model with the name of a copy, beside the model that has that name without the suffix.
  const candidates = models.flatMap((copy): [Model, Model][] => {
    if (!copy.name.endsWith(PUBLIC_CLIENT_COPY_SUFFIX) || readAsWritten.has(copy.name)) return [];
    const model = byName.get(copy.name.slice(0, -PUBLIC_CLIENT_COPY_SUFFIX.length));
    return model ? [[copy, model]] : [];
  });
  if (candidates.length === 0) return copies;

  const reached = reachableModelNames(modelNamesIn(narrowedEntries), (name) => byName.get(name));
  const sent = new Set(modelNamesOf(narrowedEntries));
  const written = writtenNames(byName);
  const contentOf = (model: Model): Model => renameModelRefs({ ...model, name: '' }, written, true);
  const writtenName = (name: string): string => written.get(name) ?? name;
  // Model `alias`, which leads to the union `union`, as a reader that reads the union as `to` reads it (`BodyViews.modelIn`).
  const declaredIn = (variants: readonly TypeRef[], field: string): boolean =>
    variants.some((v) => declaresField(v, field, (name) => byName.get(name), new Set()));
  const aliasFor = (alias: Model, union: Model, to: UnionComponent): Model =>
    narrowAlias(
      alias,
      union,
      to.union,
      (field) => declaredIn(to.variants, field),
      (field) => declaredIn(unionVariantsOf(union) ?? [], field),
      writtenName,
    );
  for (const [copy, model] of candidates) {
    if (!reached.has(copy.name)) continue;
    const component = unionComponentOf(model.name, byName);
    const behind = unionBehind(model.name, byName);
    const forms = [model];
    if (behind?.union === model) forms.push(narrowNamedUnion(model, publicModels));
    // The copy of a model that leads to a union leads to the form of the
    // union that its body reads, so the model loses what that form lost.
    const to = behind && behind.union !== model ? unionBehind(copy.name, byName) : undefined;
    if (behind && to) forms.push(aliasFor(model, behind.union, to));
    if (!forms.some((form) => sameContent(contentOf(form), contentOf(copy)))) continue;
    // The two kinds of `BodyViews.apply`: the copy of a component that a
    // body sends beside a reader as written, and each other copy. A body
    // sends a component by its name or by the name of an alias of it.
    const sentComponent = (component?.variants.length ?? 0) > 0 && sent.has(copy.name);
    if (sentComponent && readAsWritten.has(model.name)) copies.entryCopies.set(copy.name, model.name);
    else copies.paired.set(model.name, copy.name);
  }
  return copies;
}

/**
 * Each model name that is the name of a copy, with the name of the model
 * that the copy was made from: the name without its copy suffixes
 * (`PUBLIC_CLIENT_COPY_SUFFIX`, `PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX`),
 * while `byName` has a model of the shorter name. For example,
 * `DogPublicClient` and `DogPublicClientAllVariants` give `Dog` when the
 * models hold `Dog`. Two references name the same model, the copies aside,
 * when the two names give one name here.
 */
function writtenNames(byName: ReadonlyMap<string, Model>): Map<string, string> {
  const suffixes = [PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX, PUBLIC_CLIENT_COPY_SUFFIX];
  const written = new Map<string, string>();
  for (const name of byName.keys()) {
    let origin = name;
    for (;;) {
      const at = origin;
      const suffix = suffixes.find((s) => at.endsWith(s) && byName.has(at.slice(0, -s.length)));
      if (suffix === undefined) break;
      origin = at.slice(0, -suffix.length);
    }
    if (origin !== name) written.set(name, origin);
  }
  return written;
}

/**
 * Whether two values of the IR have the same content. The order of the
 * keys of an object does not count, and a key with the value `undefined`
 * is the same as no key.
 */
function sameContent(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => sameContent(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every((key) => sameContent(left[key], right[key]));
}

/**
 * Remove the omitted fields from the request-body models and from the bases
 * they extend. A model that is also response surface is copied and the copy
 * is stripped instead; `renames` says which, and gives the name of the copy.
 *
 * The copy is named `<Name>PublicClient`. Pass 2 gives that name to the
 * narrowed copy of a model. When the models hold that narrowed copy and the
 * model as written must be copied here too, the copy made here is named
 * `<Name>PublicClientAllVariants` (`CopyNames.strippedCopyOf`). No response
 * uses the narrowed copy, so it loses its fields in place and keeps its
 * name. The two copies of a union component refer to one stripped model
 * for each variant that they share, when pass 2 made no copy of that
 * variant.
 *
 * The models that change are one closure (`dependents`), and each of them
 * is copied or changed in place by the step that pass 2 uses too
 * (`withNewForms`).
 *
 * `copies` holds the narrowed copies of `models` (`narrowedCopiesIn`). A run
 * that follows no deeper reference has one model where pass 2 now has the
 * model and its narrowed copy, and a body that names that model strips it
 * for each body that reaches it. The two forms keep that. When no reader
 * outside the bodies reads the model, a body that names one of the two
 * strips the two. Thus no body gets an omitted field back because pass 2
 * made a copy. For example, `importPet` carries the mark and sends `Home`,
 * and the narrowed body of `createPet` reaches `Home` through a field of
 * `Dog`. The body of `createPet` reads `HomePublicClient`, and that copy
 * loses the omitted fields with `Home`.
 */
function stripOmittedFields(
  models: Model[],
  bodyNames: ReadonlyMap<string, boolean>,
  omit: Set<string>,
  responseReachable: Set<string>,
  copyNames: CopyNames,
  copies: NarrowedCopies,
): { models: Model[]; renames: Map<string, string> } {
  const byName = new Map(models.map((m) => [m.name, m]));

  // A model that pass 2 split and its narrowed copy are one body model: a
  // body that names one of the two strips the two. Only request bodies read
  // such a model, so the two change in place.
  const otherForm = new Map<string, string>();
  for (const [name, copy] of copies.paired) {
    if (responseReachable.has(name)) continue;
    otherForm.set(name, copy);
    otherForm.set(copy, name);
  }
  // The copy of a sent component beside a reader as written names the
  // component too, in each place but a body entry.
  const componentOf = (copy: string): string | undefined => {
    const component = copies.entryCopies.get(copy);
    return component === undefined || responseReachable.has(component) ? undefined : component;
  };

  // The variants of a body model that is a union by itself: those of a
  // union component, or the models that the mapping of an object model
  // names (`unionVariantsOf`). A model that leads to a union through a base
  // has a copy of that mapping, and the chain reaches those variants
  // through the base.
  const variantNamesOf = (model: Model): string[] =>
    unionBehind(model.name, byName)?.union === model ? modelNamesOf(unionVariantsOf(model) ?? []) : [];

  // The chain: the body models, the variants of the union components among
  // them, and transitively the bases they extend. `deeper` says that the
  // place is a variant or a base, not a body entry.
  const chain = new Set<string>();
  const queue = [...bodyNames].map(([name, deeper]) => ({ name, deeper }));
  while (queue.length > 0) {
    const { name, deeper } = queue.pop()!;
    const component = deeper ? componentOf(name) : undefined;
    if (component !== undefined && !chain.has(component)) queue.push({ name: component, deeper: true });
    if (chain.has(name)) continue;
    const model = byName.get(name);
    if (!model) continue;
    chain.add(name);
    for (const ref of [...modelNamesOf(model.bases ?? []), ...variantNamesOf(model)]) {
      queue.push({ name: ref, deeper: true });
    }
    const other = otherForm.get(name);
    if (other !== undefined) queue.push({ name: other, deeper: true });
  }

  // A model changes when it declares an omitted field, or when a base or a
  // variant of its does (the reference must then follow the copy).
  const needs = dependents(
    chain,
    (name) => byName.get(name)!.fields.some((f) => omit.has(f.name)),
    (name) => {
      const model = byName.get(name)!;
      return [...modelNamesOf(model.bases ?? []), ...variantNamesOf(model)];
    },
  );

  // A shared model stays as it was for the responses, and its copy follows
  // it. No model of `models` has the name of a copy made here: `CopyNames`
  // stops the run when a model of the document has it, and gives the
  // second name when the models hold a narrowed copy of the same model.
  const narrowed = new Set([...copies.paired.keys(), ...copies.entryCopies.values()]);
  return withNewForms(
    models,
    needs,
    responseReachable,
    (name) => copyNames.strippedCopyOf(name, narrowed.has(name)),
    (model, renames) => {
      const stripped = model.fields.filter((f) => !omit.has(f.name));
      return renameModelRefs({ ...model, fields: stripped }, renames, false);
    },
  );
}

/**
 * `model` with its references on the copies of `renames`: its bases, its
 * variants, its discriminator mapping, and `inheritedFrom` of each field.
 * Pass 3 follows those references and no other. With `deep`, the type of
 * each field follows the copies too, at any depth: pass 2 follows each
 * reference of a model.
 */
function renameModelRefs(model: Model, renames: ReadonlyMap<string, string>, deep: boolean): Model {
  return {
    ...model,
    fields: model.fields.map((f) => {
      const type = deep ? renameRef(f.type, renames, true) : f.type;
      const inheritedFrom = f.inheritedFrom && renameRef(f.inheritedFrom, renames, deep);
      if (type === f.type && inheritedFrom === f.inheritedFrom) return f;
      return { ...f, type, ...(inheritedFrom ? { inheritedFrom } : {}) };
    }),
    ...(model.bases ? { bases: model.bases.map((b) => renameRef(b, renames, deep)) } : {}),
    ...(model.variants ? { variants: model.variants.map((v) => renameRef(v, renames, deep)) } : {}),
    ...(model.discriminator
      ? { discriminator: { ...model.discriminator, mapping: renameMapping(model.discriminator.mapping, renames) } }
      : {}),
  };
}

/**
 * `ref` with every model name that `renames` maps on its copy, through
 * `nullable` and union wrappers: the places where a body names a model.
 * With `deep`, through array and map wrappers too: each place where a type
 * names a model. A type that names no such model is returned as it is.
 */
function renameRef(ref: TypeRef, renames: ReadonlyMap<string, string>, deep = false): TypeRef {
  if (ref.kind === 'model') {
    const copy = renames.get(ref.name);
    return copy === undefined ? ref : { ...ref, name: copy };
  }
  if (ref.kind === 'nullable') {
    const inner = renameRef(ref.inner, renames, deep);
    return inner === ref.inner ? ref : { ...ref, inner };
  }
  if (ref.kind === 'union') {
    const variants = ref.variants.map((v) => renameRef(v, renames, deep));
    const mapping = ref.discriminator?.mapping;
    const moved = mapping !== undefined && Object.values(mapping).some((name) => renames.has(name));
    if (variants.every((v, i) => v === ref.variants[i]) && !moved) return ref;
    const next: UnionType = { ...ref, variants };
    if (ref.discriminator && mapping) {
      next.discriminator = { ...ref.discriminator, mapping: renameMapping(mapping, renames) };
    }
    return next;
  }
  if (!deep) return ref;
  if (ref.kind === 'array') {
    const items = renameRef(ref.items, renames, true);
    return items === ref.items ? ref : { ...ref, items };
  }
  if (ref.kind === 'map') {
    const valueType = renameRef(ref.valueType, renames, true);
    const keyType = ref.keyType && renameRef(ref.keyType, renames, true);
    if (valueType === ref.valueType && keyType === ref.keyType) return ref;
    return { ...ref, valueType, ...(keyType ? { keyType } : {}) };
  }
  return ref;
}

/**
 * A body entry that refers to a model of `renames`, with that reference on
 * the copy, through `nullable` wrappers. Each other entry is returned as
 * it is: an inline union, an array.
 */
function renameEntryRef(ref: TypeRef, renames: ReadonlyMap<string, string>): TypeRef {
  if (ref.kind === 'nullable') {
    const inner = renameEntryRef(ref.inner, renames);
    return inner === ref.inner ? ref : { ...ref, inner };
  }
  return ref.kind === 'model' ? renameRef(ref, renames) : ref;
}

function renameMapping(mapping: Record<string, string>, renames: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(mapping).map(([value, name]) => [value, renames.get(name) ?? name]));
}

/**
 * The operation with its request references pointed at the copies, in
 * every media type. The entry that `requestBody` was read from still shares
 * its TypeRef. An operation of which no media type is read as `requestBody`
 * carries its body in `requestBodyContents` only, and those entries follow
 * the copies too. `rename` gives an entry with its references on the
 * copies: pass 3 follows the references where a body names a model
 * (`renameRef`), and pass 2 follows each reference of an entry, the items
 * of an array body included.
 */
function renameBodyRefs(op: Operation, rename: (ref: TypeRef) => TypeRef): Operation {
  const body = op.requestBody && rename(op.requestBody);
  const contents = op.requestBodyContents?.map((content) => {
    const type = body !== undefined && content.type === op.requestBody ? body : rename(content.type);
    return type === content.type ? content : { ...content, type };
  });
  const unchanged =
    body === op.requestBody && (contents === undefined || contents.every((c, i) => c === op.requestBodyContents![i]));
  if (unchanged) return op;
  const next: Operation = { ...op };
  if (body !== undefined) next.requestBody = body;
  if (contents) next.requestBodyContents = contents;
  return next;
}
