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
import {
  collectModelTypeRefs,
  collectOperationTypeRefs,
  collectWebhookTypeRefs,
  mapArrayChildren,
  mapTypeRef,
} from './types.js';
import { declaredBodyField, type DeclaredField } from './body-field.js';
import { bodyOwnedQueryParamNames, settleQueryParamOrder, splitQueryParams } from './body-owned-query-params.js';
import {
  declaresField,
  ownFieldsOf,
  unionBehind,
  unionComponentOf,
  unionVariantsOf,
  type UnionComponent,
} from './union-component.js';
import { pickRequestBodyContent } from './media-type.js';
import type { OperationHint, SplitHint } from './operation-hints.js';
import { inOperationKeyOrder } from './operation-key-order.js';
import { isBodyGroupMember, listedParameters } from './parameter-group-kind.js';
import { matchSplitTarget } from './split-target.js';

/**
 * The Operation Object and Schema Object extension that marks public-client
 * surface. `x-public-client: true` on an operation means a client that holds
 * no API key may call it. On a request-body `oneOf` or `anyOf` variant it means the
 * operation may be called that way with that variant only; the operation's
 * other variants stay confidential. The parser keeps the key in the node's
 * `extensions`. The parser reads the key for one purpose: a request body
 * keeps its union when a variant carries the key, so that the variant has
 * a model for the mark. Thus the parser does not fold a `oneOf` request
 * body into one object (`flattenDiscriminatedUnionBody`), and it does not
 * read one variant beside `null` as that variant under a nullable wrapper
 * (`loneVariantBesideNull`, `keepMarkedPointerVariants`). Outside this
 * module, nothing else in oagen reads it.
 */
export const PUBLIC_CLIENT_EXTENSION = 'x-public-client';

/**
 * The suffix of the request-only copy of a model. A run makes two kinds of
 * copy, and each is named `<Name>PublicClient`:
 *
 * - The stripped copy (`omitFields`). A model that a request body reaches,
 *   and that is also part of a response, keeps its fields there. The copy
 *   has no omitted field, and each reference that a body reaches points at
 *   the copy.
 * - The narrowed copy. A union component that loses its unmarked variants
 *   for one request body, and that another reader reads as written, keeps
 *   its variants there, and the narrowed bodies refer to the copy. A model
 *   that such a body reaches and that refers to the component is copied in
 *   the same way, and its copy refers to the copy of the component.
 *
 * One model can need the two copies in one run. The narrowed copy
 * then keeps this suffix, and the stripped copy gets
 * `PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX` (`CopyNames` gives each name).
 *
 * Two narrowed bodies can read one model in two forms. One form can then
 * keep this suffix (the first form of `BodyViews`), and each further form
 * gets a name that starts with it and says which form it is
 * (`FURTHER_COPY_FOR`).
 */
export const PUBLIC_CLIENT_COPY_SUFFIX = 'PublicClient';

/**
 * The suffix of the stripped copy of a model, when the models hold the
 * narrowed copy of that model: `<Name>PublicClientAllVariants`. This run
 * made that narrowed copy, or an earlier run made it (`narrowedCopiesIn`).
 * For a union component, the copy has every variant of the component,
 * without the omitted fields. For each other model, the copy refers to the
 * copy of the component with every variant: `DogPublicClientAllVariants`
 * has a field `friend: NewPetPublicClientAllVariants`.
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

/**
 * The two words of the name of a further narrowed copy of a model:
 * `<Name>PublicClientFor<A>And<B>`. Two operations kept through their
 * variants can read one model in two forms, and each form needs a name.
 * One form can be the first form (`BodyViews`): it has the name of
 * `PUBLIC_CLIENT_COPY_SUFFIX`, or is in place. Each further form is a
 * copy with this name. `<A>` and `<B>` are the union components that the
 * form reads with their marked variants only, in the order of their names
 * (`CopyNames.furtherCopyOf`).
 *
 * Example: `Dog` has a field `toy: Toy`. `POST /pets` sends `NewPet`, and
 * `POST /adoptions` sends `NewPet` as JSON and `Toy` as a form. The first
 * body reads `Dog.toy` with every variant of `Toy`, and the second one
 * with the marked variants only. So `NewPet` has two forms: the first one
 * is `NewPet` in place, and the second one is the copy
 * `NewPetPublicClientForNewPetAndToy`.
 */
const FURTHER_COPY_FOR = 'For';
const FURTHER_COPY_AND = 'And';

/** Whether an IR node carries `x-public-client: true`. */
export function isPublicClient(node: { extensions?: Extensions } | undefined): boolean {
  return node?.extensions?.[PUBLIC_CLIENT_EXTENSION] === true;
}

export interface PublicClientOptions {
  /**
   * Wire names of request-body fields a public client must never send
   * (`client_secret`, for example). They are removed from each model that
   * a request body of a kept operation reaches: through a variant, a base,
   * the type of a field, the items of an array or the values of a map, to
   * each depth, in each media type. They are also removed from the members
   * of its body groups (`Operation.parameterGroups`), and from the
   * `defaults`, `inferFromClient`, `exposedParams` and `optionalParams` of
   * its hints, so no emitter writes a method that reads them from the
   * client configuration or sends them. A model a response
   * also uses is copied first, so the response keeps its fields. The copy is
   * named `<Name>PublicClient` (see `PUBLIC_CLIENT_COPY_SUFFIX`). It is named
   * `<Name>PublicClientAllVariants` when the models also hold the copy of
   * the model that the narrowed bodies read (see
   * `PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX`).
   *
   * A run over a narrowed surface can have more names than the run that
   * made the surface. The result is then the result of one run with the
   * names of the two runs.
   *
   * A union that a request body reaches does not keep a `discriminator` on
   * a field of `omitFields`: the variants that the body sends do not have
   * that field (`discriminatesByOmittedField`). That is a union that a body
   * or a field writes inline, and a union component.
   *
   * A public client does not send a parameter with such a name either. So
   * each kept operation loses its query, header and cookie parameters of
   * that name: from `queryParams`, `bodyOwnedQueryParams`, `headerParams`,
   * `cookieParams`, and from each group of
   * `x-mutually-exclusive-parameter-groups` (`omitParameters`). A name is
   * compared as written, as the name of a field. A path parameter stays,
   * and so does a query parameter that `Operation.pagination` names.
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
 * The run writes each operation that it changes with its keys in the order
 * of the parser (`inOperationKeyOrder`). So a key that the run adds has the
 * place that the parser gives it: `requestBodyDescription` is before
 * `requestBodyContentTypes`, for example.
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
 * - `queryParams` and `bodyOwnedQueryParams`. A query parameter that the
 *   narrowed body gets or loses moves to the other list
 *   (`followBodyOwnedQueryParams`). A parameter that the full body owned
 *   goes back to `queryParams` when the narrowed body has no field of its
 *   name. A parameter of `queryParams` goes to `bodyOwnedQueryParams` when
 *   each value of the narrowed body has a field of its name, and the full
 *   body had a value without that field. A parameter that moves gets its
 *   place in the document (`queryParamOrder`). A parameter with a name of
 *   `omitFields` never goes back to `queryParams`: it leaves the operation
 *   (`omitParameters`).
 *
 * So each group has the variants and the members that it has on the surface
 * of the same document with the unmarked variants deleted by hand from the
 * body. An operation that carries the mark itself keeps the two properties
 * as written.
 *
 * Two more things follow the narrowed body, by the same document by hand:
 *
 * - The own `fields` of a union component that the body sends. The parser
 *   gives such a component the properties of its inline variants as
 *   optional fields. A field that only variants that left declare leaves
 *   the narrowed component (`variantFieldsOf`). For example, `NewPet` is
 *   `oneOf` of an inline object with `breed`, which carries the mark, and
 *   of one with `indoor`. The narrowed `NewPet` has the field `breed` only.
 * - The hint of an operation kept through its variants. A name of a
 *   field that only variants that left declare leaves each list of names
 *   of the hint, when no parameter of the operation has that name
 *   (`unsentHintNames`). For example, only the unmarked variant `Cat`
 *   declares `indoor`. A hint with `defaults: { indoor: true }` and
 *   `inferFromClient: ['indoor']` then has no `indoor`. A name that no
 *   variant of the document declares stays, and so does the hint of an
 *   operation that carries the mark itself.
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
 * Two operations kept through their variants can need two different forms
 * of one model: one of them sends a component that the other one reaches
 * and does not send. Each form is then a model of its own. The form that
 * narrows the fewest components is the form above, when each other form
 * narrows those components too: in place, or `<Name>PublicClient`. Each
 * further form is a copy named `<Name>PublicClientFor<A>And<B>`, where
 * `<A>` and `<B>` are the components that the form reads with their marked
 * variants only (`BodyViews`, `CopyNames.furtherCopyOf`). So each of the
 * two bodies is the body that its operation has alone.
 *
 * A service with no kept operation is dropped, as are the document's
 * webhooks: a public client receives none. The models and enums are left in
 * place; the engine prunes them to the ones the kept operations reach, as it
 * does in every run.
 *
 * `omitFields` names the request-body fields a public client never sends.
 * No model that a request body of the result reaches has such a field
 * (`stripOmittedFields`). A body reaches a model through a variant, a base,
 * the type of a field, the items of an array or the values of a map, to
 * each depth, in each media type. For example, the body `Holder` has a
 * field `pet: Pet`, and `Pet` declares `client_secret`: `Pet` loses the
 * field.
 * A model that loses a field and that a response also uses is copied,
 * and each reference that a body reaches follows the copy: `Holder.pet`
 * becomes `PetPublicClient`. The copy is named `<Name>PublicClient`
 * too, with one exception: when the models hold a narrowed copy of the same
 * model, the narrowed copy keeps that name, and the copy of the model as
 * written is named `<Name>PublicClientAllVariants`.
 * Each name comes from the name of the model and from the kinds of copy
 * that the surface needs of it (`CopyNames`), not from the order of the
 * document. A member of a group of `x-mutually-exclusive-body-groups` with
 * an omitted name leaves the group, in each kept operation
 * (`omitGroupMembers`). A member that stays has the type of the field of
 * the stripped model, so its type follows a copy too. A group that changes
 * in that way gets a wrapper name of its own by the rule of pass 2
 * (`separateChangedGroups`).
 *
 * A union that a request body reaches does not keep a discriminator on an
 * omitted field (`discriminatesByOmittedField`): its variants do not have
 * that field. That holds for a union component, and for a union that a
 * body entry, a field or a variant writes inline. For example, the body is
 * `AnyPet = oneOf [Dog, Bird]`, with the discriminator `kind`. With
 * `omitFields: ['kind']`, `Dog` and `Bird` have no field `kind`, and the
 * `AnyPet` of the body has no discriminator. A response that reads `AnyPet`
 * keeps the discriminator: the body then reads a copy. A model that has a
 * discriminator and no `variants` keeps it (`withoutOmitted`).
 *
 * A public client does not send a parameter with a name of `omitFields`
 * either. Each kept operation loses its query, header and cookie
 * parameters of that name (`omitParameters`): from `queryParams`,
 * `bodyOwnedQueryParams`, `headerParams` and `cookieParams`, and from each
 * group of `x-mutually-exclusive-parameter-groups`. So no emitter writes
 * such a value into the URL, a header or a cookie. For example, `GET
 * /token` declares the query parameters `client_secret` and `code`. With
 * `omitFields: ['client_secret']`, its `queryParams` is `[code]`. Two
 * kinds of parameter stay: a path parameter, and a query parameter that
 * `pagination` names. The operation cannot build its URL or its iterator
 * without them. A parameter that leaves is not a reader of a model: the
 * run reads each model as it reads the model for the same document without
 * that parameter.
 *
 * The run stops when a copy needs a name that a type of the document has:
 * a model or an enum (`documentTypeNames`). The message gives the model
 * that needs the copy, the name, and the kind of the type that has it.
 * It also gives the first place of the document that refers to that type:
 * the parser derives the name of an inline schema, and such a name is not
 * a key of the document. The run also stops when a reference of the
 * document uses the name and no model and no enum has it. The message
 * then gives the place of that reference.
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
 * A parameter follows that rule too. A run without a name in `omitFields`
 * can move a query parameter of that name back to `queryParams`
 * (`followBodyOwnedQueryParams`). A later run with the name removes the
 * parameter there, and one run removes it from `bodyOwnedQueryParams`. The
 * two results have the same lists.
 *
 * Two kinds of model do not follow the rule. The first one is a model that
 * a parameter with an omitted name reads: a query parameter
 * `client_secret` of type `Leaf`. A run without that name reads the
 * parameter as a reader of `Leaf`, and gives the request bodies a copy of
 * `Leaf`. A later run with the name removes the parameter, and the copy
 * stays. One run with the name reads no such reader, and changes `Leaf` in
 * place. The bodies of the two results then have the same content, and the
 * names of their models differ.
 *
 * The second one is a model that no kept operation reads. A body can
 * reach a model only through a field that a later run omits: `Safe.secret`
 * has the type `Key`. A run with `['note']` reaches `Key` and removes
 * `Key.note`. A later run with `['secret']` removes `Safe.secret`, and no
 * body reaches `Key` then. One run with the two names does not reach
 * `Key`, and leaves it as written. The models that the kept operations
 * reach are the same in the two results.
 *
 * A model that only a mapping names is such a model too, when the mapping
 * names it outside the variants of its union. A run with the name of the
 * discriminator property removes the omitted fields from that model, and
 * then it removes the discriminator with its mapping. A later run with
 * another name does not reach the model, and one run with the two names
 * does. In the two results no request body refers to that model.
 *
 * The wrapper name of a group can differ too. A group of parameters keeps
 * a path parameter with an omitted name and loses another member, and a
 * body group with the same wrapper name loses the two. One run changes the
 * two groups, and each gets a name of its own. With one name in each run,
 * the first run changes the body group only, and the group of parameters
 * keeps its wrapper name (`separateChangedGroups`). In the two results,
 * one wrapper name has one list of members.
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
  // The names that the `targetVariant` of a `split` wrapper is read against (`matchSplitTarget`).
  const modelNames = spec.models.map((m) => m.name);
  const keptByService: { service: Service; kept: KeptOperation[] }[] = [];
  for (const service of spec.services) {
    const kept: KeptOperation[] = [];
    for (const op of service.operations) {
      const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
      let variantNames: Set<string> | undefined;
      if (!isPublicClient(op)) {
        variantNames = new Set(markedVariantNamesOf(op, modelsByName, publicModels));
        if (variantNames.size === 0) continue;
      }
      const hint = hints?.[key];
      if (nextHints && hint) nextHints[key] = narrowHint(hint, variantNames, modelNames, omit);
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
  // model that only narrowed bodies read is changed in place. A model that
  // two narrowed bodies read in two forms gets one more copy for each
  // further form.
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
  // A parameter that pass 3 removes is not a reader (`omitParameters`).
  const readAsWritten = namesReadAsWritten(
    keptByService.flatMap(({ kept }) => kept.map((k) => ({ ...k, op: omitParameters(k.op, omit) }))),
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
  // The names that a `targetVariant` is read against in this pass: the models of `spec` and the copies of this pass.
  const namesWithCopies = [...new Set([...modelNames, ...narrowedModels.keys()])];
  const groupChanges: GroupChanges = new Map();
  // Each entry of each body kept through its variants, as the surface has it.
  const narrowedEntries: TypeRef[] = [];
  let services: Service[] = bodiesByService.map(({ service, operations }) => ({
    ...service,
    operations: operations.map(({ kept, op, view }) => {
      if (!view) return op;
      const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
      const hint = nextHints?.[key];
      if (nextHints && hint) nextHints[key] = renameSplitTargets(hint, view.renames, namesWithCopies);
      const body = renameBodyRefs(op, (ref) => renameEntryRef(renameRef(ref, view.renames), view.sentAsWritten));
      narrowedEntries.push(...bodyTypeRefsOf(body));
      const narrowed = narrowBodyReaders(kept.op, body, modelsByName, narrowedModels, view.renames, groupChanges, omit);
      // A hint names fields of the body. A name of a field that left with
      // a variant leaves the hint too (`unsentHintNames`).
      if (nextHints && hint) {
        const unsent = unsentHintNames(nextHints[key], kept.op, modelsByName, narrowed, narrowedModels);
        nextHints[key] = narrowHint(nextHints[key], undefined, [], unsent);
      }
      return narrowed;
    }),
  }));
  services = separateChangedGroups(services, groupChanges);

  // Pass 3: the fields a public client never sends. Each model that a
  // request body of the surface reaches loses them (`stripOmittedFields`):
  // through a variant, a base, a field, the items of an array or the values
  // of a map, to each depth, in each media type. A model that a response
  // also reads is copied, and the copy is stripped. Pass 2 and this pass
  // can each need a copy of one model, so they ask one `CopyNames` for the
  // names. This pass reads the narrowed copies from the models
  // (`narrowedCopiesIn`): those that pass 2 made, and those that an earlier
  // run made when `spec` is a narrowed surface.
  //
  // A public client does not send a parameter with such a name either. So
  // each kept operation loses its query, header and cookie parameters of
  // that name (`omitParameters`). A parameter that leaves is not a reader
  // of a model, for pass 2 and for this pass: `readers` holds each kept
  // operation without those parameters.
  if (omit.size > 0) {
    const readers = services.map((s) => ({ ...s, operations: s.operations.map((op) => omitParameters(op, omit)) }));
    const bodyNames = modelNamesIn(services.flatMap((s) => s.operations.flatMap(bodyTypeRefsOf)));
    let renames: ReadonlyMap<string, string> = NO_RENAMES;
    if (bodyNames.length > 0) {
      // The models before this pass makes a copy: a `targetVariant` names one of them.
      const beforeStrip = models;
      const stripped = stripOmittedFields(
        models,
        bodyNames,
        omit,
        responseReachableNames(readers, models),
        copyNames,
        narrowedCopiesIn(models, narrowedEntries, readAsWritten, publicModels),
      );
      models = stripped.models;
      renames = stripped.renames;
      if (renames.size > 0) {
        if (nextHints) {
          // The names before the rename, and the names of the copies of this pass.
          const names = [...new Set([...beforeStrip, ...models].map((m) => m.name))];
          nextHints = renameHintTargets(nextHints, renames, names);
        }
        services = services.map((s) => ({
          ...s,
          operations: s.operations.map((op) => renameBodyRefs(op, (ref) => renameRef(ref, renames))),
        }));
      }
    }
    // A member of a body group is a field of the body. So an omitted field
    // leaves the groups of each kept operation too, and a member that stays
    // follows the copies as the field of its model does. A group of
    // parameters loses each member whose parameter leaves its operation. So
    // each group loses the same names, and two groups that had one wrapper
    // name keep it. One kind of member with an omitted name stays: a
    // parameter that `omitParameters` keeps. A group of another operation
    // that had the same wrapper name and that loses that member gets a name
    // of its own. The group step reads the parameter lists of the
    // operation, so the lists lose the parameters after it.
    const omitChanges: GroupChanges = new Map();
    services = services.map((s) => ({
      ...s,
      operations: s.operations.map((op) => omitParameters(omitGroupMembers(op, omit, renames, omitChanges), omit)),
    }));
    services = separateChangedGroups(services, omitChanges);
    // A discriminator names a field of each variant of a union. An omitted
    // field leaves each model that a body reaches. So no union that a body
    // reaches keeps a discriminator on such a field
    // (`discriminatesByOmittedField`). A union component and a union in a
    // field lost it with the omitted fields (`stripOmittedFields`). A union
    // that a body entry writes inline loses it here, in each media type.
    // Each other key of the union stays.
    services = services.map((s) => ({
      ...s,
      operations: s.operations.map((op) => renameBodyRefs(op, (ref) => withoutOmittedDiscriminators(ref, omit))),
    }));
  }

  // The key order of each operation that the run made. A pass writes an
  // operation as a copy of the one before, so a key that the pass adds is
  // the last key of the copy: `requestBodyDescription`, when the run reads
  // it again for an operation that had none. Each such operation gets the
  // key order of the parser here, after the last pass
  // (`inOperationKeyOrder`). So the JSON text of an operation is the text
  // that the parser gives for the surface written by hand. An operation
  // that the run did not change stays the object of the input.
  const asWritten = new Set(keptByService.flatMap(({ kept }) => kept.map(({ op }) => op)));
  services = services.map((service) => ({
    ...service,
    operations: service.operations.map((op) => (asWritten.has(op) ? op : inOperationKeyOrder(op))),
  }));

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
 * `oneOf` of `null` variants alone, for example. The result is `undefined` for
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
 *   that left is not a field that the body can send. The fields of the
 *   variants that stay are in the order in which the variants of
 *   `narrowed` declare them, as the fields of the component are
 *   (`variantFieldsOf`, `inVariantOrder`).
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
 * - A variant of `narrowed` declares a field of its name. `placeOf` gives
 *   the place of the field among those variants (`variantPlaceOf`), or
 *   `undefined` when none of them declares it.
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
  placeOf: (field: string) => VariantPlace | undefined,
  declared: (field: string) => boolean,
  nameOf: (name: string) => string = (name) => name,
): Model {
  const namesIn = (model: Model): string[] =>
    [...modelNamesOf(model.variants ?? []), ...Object.values(model.discriminator?.mapping ?? {})].map(nameOf);
  const written = new Set(namesIn(union));
  const stays = new Set(namesIn(narrowed));
  const left = new Set([...written].filter((name) => !stays.has(name)));
  if (left.size === 0) return alias;
  const entries = Object.entries(alias.discriminator?.mapping ?? {});
  const mapping = entries.filter(([, target]) => !left.has(nameOf(target)));
  const hasMapping = !union.variants || entries.some(([, target]) => written.has(nameOf(target)));
  // A field that the model adds to the union stays, and it keeps its place.
  const added = (f: Field): boolean => f.inheritedFrom !== undefined || !declared(f.name);
  const fields = hasMapping
    ? alias.fields
    : inVariantOrder(
        alias.fields.filter((f) => added(f) || placeOf(f.name) !== undefined),
        (f) => (added(f) ? undefined : placeOf(f.name)),
      );
  const sameFields = fields.length === alias.fields.length && fields.every((f, i) => f === alias.fields[i]);
  if (sameFields && mapping.length === entries.length) return alias;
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
 *
 * A reference uses a name of that namespace too. So the map also has the
 * name of each reference of the document, with the first place that
 * refers to it (`eachTypeReference`). That place serves two messages:
 *
 * - A type has the name. The parser derives the name of an inline schema:
 *   the inline enum of the property `public_client` of `App` is
 *   `AppPublicClient`. Such a name is not a key of the document. The
 *   message gives the place, and the reader finds the schema there.
 * - No type has the name: `kind` is absent. A discriminator mapping can
 *   name a schema that the document does not have, for example. A copy of
 *   that name is then the model that the reference reads, and a second
 *   run makes a copy of that copy. So a copy must not take such a name
 *   either.
 *
 * The references are read in full, as the two lists are: those of each
 * model, of each operation and of each webhook, kept or not. A name that
 * the document uses is not free, wherever the document uses it. So the
 * run stops for the same documents when the document gets the type that
 * the reference names: a type that only a dropped operation reads stops
 * the run too.
 */
function documentTypeNames(spec: ApiSpec): Map<string, DocumentTypeName> {
  const names = new Map<string, DocumentTypeName>();
  for (const e of spec.enums) names.set(e.name, { kind: 'an enum' });
  for (const model of spec.models) names.set(model.name, { kind: 'a model' });
  eachTypeReference(spec, (name, place) => {
    const known = names.get(name);
    if (known === undefined) names.set(name, { place });
    else known.place ??= place;
  });
  return names;
}

/**
 * What the document says about one name of its types (`documentTypeNames`).
 *
 * - `kind` is the kind of the type that has the name. It is absent when no
 *   model and no enum of the document has the name: only a reference uses
 *   it.
 * - `place` is the first place of the document that refers to the name, as
 *   an error message names it: `the field public_client of App`, for
 *   example. It is absent when no place refers to the type of that name.
 */
type DocumentTypeName = { kind: DocumentTypeKind; place?: string } | { kind?: undefined; place: string };

/**
 * The name of each type that `ref` refers to, at any depth of `nullable`,
 * array, map and union wrapper: each model, each enum, and each model that
 * the discriminator mapping of an inline union names.
 */
function typeNamesIn(ref: TypeRef): string[] {
  return mapTypeRef<string[]>(ref, {
    primitive: () => [],
    literal: () => [],
    model: (r) => [r.name],
    enum: (r) => [r.name],
    array: (_, items, prefix) => (prefix ? [...prefix.flat(), ...items] : items),
    nullable: (_, inner) => inner,
    map: (_, value, key) => [...(key ?? []), ...value],
    union: (r, variants) => [...variants.flat(), ...Object.values(r.discriminator?.mapping ?? {})],
  });
}

/**
 * Each reference of `spec` to a type, with the place that it is in, as an
 * error message names it. The references of the models come first, then
 * those of the operations, then those of the webhooks, each in the order
 * of the document:
 *
 * - Of a model: the type of each field and its `inheritedFrom`, each
 *   variant, each base, each entry of the discriminator mapping, and the
 *   default of each type parameter. A model that refers to itself is not
 *   such a place: that reference does not say where the name comes from.
 * - Of an operation: each parameter, each member of a parameter group (a
 *   member of a body group has a type of its own), each media type of the
 *   request body, each callback, and each other reference
 *   (`collectOperationTypeRefs`). Each such other reference is one of a
 *   response: a body, an error, a header, the iterator. A reference of an
 *   operation is given one time, with the first of those places.
 * - Of a webhook: each reference (`collectWebhookTypeRefs`).
 *
 * A reference names a model or an enum at any depth of its type, and the
 * discriminator mapping of an inline union names models too
 * (`typeNamesIn`).
 */
function eachTypeReference(spec: ApiSpec, see: (name: string, place: string) => void): void {
  const read = (refs: readonly (TypeRef | undefined)[], place: string, self?: string): void => {
    for (const ref of refs) {
      if (ref === undefined) continue;
      for (const name of typeNamesIn(ref)) if (name !== self) see(name, place);
    }
  };
  for (const model of spec.models) {
    const self = model.name;
    for (const f of model.fields) read([f.type, f.inheritedFrom], `the field ${f.name} of ${self}`, self);
    read(model.variants ?? [], `a variant of ${self}`, self);
    read(model.bases ?? [], `a base of ${self}`, self);
    for (const name of Object.values(model.discriminator?.mapping ?? {})) {
      if (name !== self) see(name, `the discriminator mapping of ${self}`);
    }
    read(
      (model.typeParams ?? []).map((p) => p.default),
      `a type parameter of ${self}`,
      self,
    );
  }
  for (const service of spec.services) {
    for (const op of service.operations) {
      const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
      // The parts of the operation share TypeRef objects with the full list
      // of its references, so each part reads only what no part before it read.
      const done = new Set<TypeRef>();
      const part = (refs: readonly TypeRef[], place: string): void => {
        read(
          refs.filter((ref) => !done.has(ref)),
          place,
        );
        for (const ref of refs) done.add(ref);
      };
      for (const p of listedParameters(op)) part([p.type], `the parameter ${p.name} of ${key}`);
      for (const group of op.parameterGroups ?? []) {
        const members = group.variants.flatMap((variant) => variant.parameters);
        part(
          members.map((p) => p.type),
          `the parameter group ${group.name} of ${key}`,
        );
      }
      part(bodyTypeRefsOf(op), `the request body of ${key}`);
      part((op.callbacks ?? []).flatMap(collectWebhookTypeRefs), `a callback of ${key}`);
      // Each reference that is left is one of a response.
      part(collectOperationTypeRefs(op), `a response of ${key}`);
    }
  }
  for (const webhook of spec.webhooks ?? []) read(collectWebhookTypeRefs(webhook), `the webhook ${webhook.name}`);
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
 * - A further narrowed copy of a model is
 *   `<Name>PublicClientFor<A>And<B>` (`furtherCopyOf`). The run makes it
 *   only when the narrowed bodies read the model in two or more forms
 *   (`BodyViews.apply`). The first form of the model, when it has one, has
 *   the name above or is in place.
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
 * The same check stops the run when a reference of the document uses the
 * name and no type has it. Thus each copy name is free in the document:
 * only the references that the run writes read a copy. A second run with
 * the same options then finds no copy that another reader reads, and
 * changes nothing.
 *
 * Two models of the result never have the same name. The two suffixes end
 * differently, so only the two copies of one component can get one name,
 * and the stripped copy of a component that has a narrowed copy takes the
 * second name. The name of a further narrowed copy has the names of its
 * components after the first suffix. Such a name can be the name of
 * another copy only when a name of the document holds a word of a copy
 * name, and the run then stops (`madeOnce`). A copy does not have the name
 * of an enum of the result either: the run leaves the enums of the
 * document as they are.
 */
class CopyNames {
  /** `documentTypes` holds the type names of the input (`documentTypeNames`), before the run adds a copy. */
  constructor(private readonly documentTypes: ReadonlyMap<string, DocumentTypeName>) {}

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
    const why = sent
      ? `${name} is sent with its public variants only by one operation and read with every variant by another reader,`
      : `${name} reaches a component that one operation sends with its public variants only, and another reader reads ${name} as written,`;
    this.refuseDocumentName(copy, why);
    return this.madeOnce(copy, why);
  }

  /**
   * The name of a further narrowed copy of model `name`:
   * `<Name>PublicClientFor<A>And<B>`. The narrowed bodies of the run read
   * `name` in two or more forms, and this copy is not the first form
   * (`BodyViews.apply`). `components` holds the union components that the
   * form reads with their marked variants only, in the order of their
   * names. Thus the name says which form the copy is. It comes from the
   * names of the models only, not from the order of the document.
   */
  furtherCopyOf(name: string, components: readonly string[]): string {
    const copy = `${name}${PUBLIC_CLIENT_COPY_SUFFIX}${FURTHER_COPY_FOR}${components.join(FURTHER_COPY_AND)}`;
    const why = `${name} has a further form for the narrowed bodies, which reads ${components.join(' and ')} with the public variants only,`;
    this.refuseDocumentName(copy, why);
    return this.madeOnce(copy, why);
  }

  /** The name of each copy that this run made (`madeOnce`). */
  private readonly made = new Set<string>();

  /**
   * `copy`, the name of a new copy of this run. The run stops when it made
   * a copy of that name before: two models of the result must not have one
   * name. `why` says which model needs the copy, and for what. Two copies
   * get one name only when a name of the document holds a word of a copy
   * name. For example, one further form of `Den` reads the component
   * `CatAndDog`, and another one reads the components `Cat` and `Dog`:
   * each of the two is `DenPublicClientForCatAndDog`.
   */
  private madeOnce(copy: string, why: string): string {
    if (this.made.has(copy)) {
      throw new Error(
        `public-client: ${why} and would be copied as ${copy}, but another copy of this run already has that name`,
      );
    }
    this.made.add(copy);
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
    const why = `${name} is both request and response surface`;
    this.refuseDocumentName(copy, why);
    return this.madeOnce(copy, why);
  }

  /**
   * Stop the run when the document uses the name `copy`. `why` says which
   * model needs the copy, and for what.
   *
   * - A type of the document is named `copy`: a model or an enum. The
   *   message names the kind of that type. It also names the first place
   *   that refers to the type, when the document has one: the name can be
   *   one that the parser derived from that place.
   * - No type is named `copy`, and a reference uses the name. The message
   *   names the place of the first such reference.
   */
  private refuseDocumentName(copy: string, why: string): void {
    const taken = this.documentTypes.get(copy);
    if (taken === undefined) return;
    const holder =
      taken.kind === undefined
        ? `${taken.place} refers to that name, and no model and no enum of the document has it`
        : `${taken.kind} of that name already exists${taken.place === undefined ? '' : `: ${taken.place} refers to it`}`;
    throw new Error(`public-client: ${why} and would be copied as ${copy}, but ${holder}`);
  }
}

/**
 * How the bodies of one or more operations kept through their variants read
 * the models. The operations of one view send the same union components
 * with the marked variants only (`sent`).
 *
 * In a view, each component of `sent` has its marked variants only, at
 * each reference to it: in the body, in a field of a variant, in a base, in
 * a discriminator mapping. A model that leads to such a component through
 * its bases loses what the component loses (`BodyViews.modelIn`). Each
 * other model is as written. Those are the models that the operation reads
 * when it is the only kept operation of the document: the run then narrows
 * each component of `sent` in place.
 */
interface BodyView {
  /** The union components that a body entry of the view refers to: by name, or through a model that leads to one (`unionComponentOf`). */
  readonly sent: ReadonlySet<string>;
  /** The components of `sent` that a body entry of the view names. A component that each entry reaches through another model is not here. */
  readonly named: Set<string>;
  /** The models that the body entries of the view name, after `narrowBodies`. */
  readonly roots: Set<string>;
  /** The models that the bodies of the view reach, each read as the view reads it. */
  reached: Set<string>;
  /**
   * The models that have a narrowed form in the view, each with the key of
   * that form: the components of `sent` that lose a variant and that
   * the model reaches in the view, with the aliases that change with them
   * (`BodyViews.changesIn`). Such a component reaches itself. Two
   * views read one form of a model when the two keys are equal, and two
   * forms when the keys differ (`BodyViews.apply`). A component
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
 * One narrowed form of a model, as `BodyViews.apply` places it: its key
 * (`BodyView.forms`), and the union components of that key. The key holds
 * each model that the form reads in another way than the document has it:
 * the components that its view sends and that lose a variant, and each
 * model that changes with such a component (an alias of it, for example).
 * `components` holds the first kind only, in the order of their names: the
 * form reads each of them with its marked variants only. The second kind
 * follows from the first one, so `components` says which form it is.
 */
interface PlacedForm {
  key: string;
  components: string[];
}

/** The models of the key of a narrowed form, in the order of their names. */
function membersOf(key: string): string[] {
  return JSON.parse(key) as string[];
}

/**
 * The order of the forms of one model in the result: the form with fewer
 * components comes first, and then the form whose components come first in
 * the order of their names. Thus the order comes from the names of the
 * models only, and two different forms never have one place.
 */
function compareForms(a: PlacedForm, b: PlacedForm): number {
  const [x, y] = [a.components, b.components];
  if (x.length !== y.length) return x.length - y.length;
  for (let i = 0; i < x.length; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** Whether each component of the form `part` is a component of the form `whole`. */
function isPartOf(part: PlacedForm, whole: PlacedForm): boolean {
  const components = new Set(whole.components);
  return part.components.every((name) => components.has(name));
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
 * narrowed form takes the place of the model. Each body that reads that
 * form shares it.
 *
 * Two views can read one model in two different forms. For example,
 * `createPet` sends `NewPet`, `adoptPet` sends `NewPet` and `Toy`, and
 * `Dog` has a field of type `Toy`. `createPet` reads that field with every
 * variant of `Toy`, and `adoptPet` reads it with the marked variants only:
 * two forms of `NewPet`. The key of a form says which form it is
 * (`BodyView.forms`): the components that the form reads with their marked
 * variants only, and each model that changes with one of them (an alias,
 * for example). A model then has one form for each key, and each form is a
 * model of its own (`apply`):
 *
 * - The first form is the form of the question above: in place, or
 *   `<Name>PublicClient`. It is the form whose components are part of the
 *   components of each other form of the model (`isPartOf`): each other
 *   form narrows what it narrows, and more. In the example, that is the
 *   form of `createPet`, with the key `NewPet`.
 * - Each further form is a copy named `<Name>PublicClientFor<A>And<B>`
 *   (`CopyNames.furtherCopyOf`). `<A>` and `<B>` are the union components
 *   of its key (`PlacedForm`). In the example, the form of `adoptPet` is
 *   `NewPetPublicClientForNewPetAndToy`.
 * - A model can be without a first form. For example, `Den` has a field of
 *   each of the two components, one operation sends `NewPet`, and another
 *   one sends `Toy`. No form of `Den` narrows a part of what the other
 *   one narrows. Each form is then a further form
 *   (`DenPublicClientForNewPet`, `DenPublicClientForToy`), and the model
 *   stays as written. So the name `<Name>PublicClient` never comes from
 *   the order of two names.
 *
 * Thus no view reads a model as another view narrows it. A document in
 * which each model has one form gets no such name.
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
   * The model list with each narrowed form that a view needs: in place, or
   * as a copy after the model. `readAsWritten` holds the models that a
   * reader outside the narrowed bodies reads (`namesReadAsWritten`). The
   * call also gives each view the names of its copies (`BodyView.renames`).
   *
   * A model has one form for each key that a view has for it. The first
   * form is the form whose key is a part of each other key (`isPartOf`).
   * It is in place or is the copy `<Name>PublicClient`, by the question of
   * `BodyViews`. Each other form is a further form: a copy with a name of
   * its own (`CopyNames.furtherCopyOf`). The copies of a model come after
   * it in the order of `compareForms`. A view that sends a component with
   * the key `LOSES_NO_VARIANT` reads that component as written. Its form
   * is a copy only for a reader of `namesReadAsWritten`, and it is then
   * the first form: its key has no component.
   */
  apply(models: Model[], readAsWritten: ReadonlySet<string>, copyNames: CopyNames): Model[] {
    const views = [...this.views.values()];
    for (const view of views) this.read(view);

    // Each form of each model, with the first view that reads it. Two
    // views with one key for a model read one form.
    const formsOf = new Map<string, Map<string, BodyView>>();
    // A narrowed body is a reader as written of each model that it reaches
    // and that its view does not change.
    const readByBody = new Set<string>();
    for (const view of views) {
      for (const [name, key] of view.forms) {
        const forms = formsOf.get(name) ?? new Map<string, BodyView>();
        if (!forms.has(key)) forms.set(key, view);
        formsOf.set(name, forms);
      }
      for (const name of view.reached) if (!view.forms.has(name)) readByBody.add(name);
    }
    const isSent = (name: string): boolean => views.some((view) => view.sent.has(name));

    // For each model with a form: the key of its first form, the keys of
    // its further forms in order, and the name of each of its forms. That
    // name is the name of a copy, or the name of the model for a form in
    // place and for a form that is the model as written.
    const changed = new Set<string>();
    const shared = new Set<string>();
    const placed = new Map<string, { first?: string; further: string[]; names: Map<string, string> }>();
    // Each name is read one time, so the run asks for each copy name one time.
    for (const name of new Set(models.map((m) => m.name))) {
      const forms = formsOf.get(name);
      if (!forms) continue;
      const keys = [...forms.keys()];
      const narrowedForms = keys
        .filter((key) => key !== LOSES_NO_VARIANT)
        .map((key): PlacedForm => ({
          key,
          components: membersOf(key).filter((member) => forms.get(key)!.sent.has(member)),
        }))
        .sort(compareForms);
      // A view sends the model, and its form has the content of the model.
      const sentUnchanged = narrowedForms.length < keys.length;
      // Such a form needs no copy for a narrowed body: the two read the
      // same thing. It is a model of its own only for a reader of
      // `namesReadAsWritten`, or when the model has no other form.
      let first: string | undefined;
      if (sentUnchanged && (narrowedForms.length === 0 || readAsWritten.has(name))) first = LOSES_NO_VARIANT;
      else if (narrowedForms.every((form) => isPartOf(narrowedForms[0], form))) first = narrowedForms[0].key;
      const names = new Map<string, string>(keys.map((key) => [key, name]));
      if (first !== undefined) {
        changed.add(name);
        // A view that sends the model with the key `LOSES_NO_VARIANT` reads
        // it as written, as a body that reaches it does.
        const readByView = first !== LOSES_NO_VARIANT && (readByBody.has(name) || sentUnchanged);
        if (readAsWritten.has(name) || readByView) {
          shared.add(name);
          names.set(first, copyNames.narrowedCopyOf(name, isSent(name)));
        }
      }
      const further = narrowedForms.filter((form) => form.key !== first);
      for (const form of further) names.set(form.key, copyNames.furtherCopyOf(name, form.components));
      placed.set(name, { first, further: further.map((form) => form.key), names });
    }

    // The copies of a view: those of the models that it changes, or those
    // of the components that it sends as written.
    const copiesIn = (view: BodyView, changes: boolean): Map<string, string> =>
      new Map(
        [...view.forms].flatMap(([name, key]): [string, string][] => {
          const copy = placed.get(name)?.names.get(key);
          return copy !== undefined && copy !== name && (key !== LOSES_NO_VARIANT) === changes ? [[name, copy]] : [];
        }),
      );
    for (const view of views) {
      view.renames = copiesIn(view, true);
      view.sentAsWritten = copiesIn(view, false);
    }
    // The form of `model` with the key `key`, as the first view that has
    // that form reads it. Each view with that key reads the same form.
    const formOf = (model: Model, key: string): Model => {
      const view = formsOf.get(model.name)!.get(key)!;
      return renameModelRefs(this.modelIn(view, model.name) ?? model, view.renames);
    };
    return withNewForms(
      models,
      changed,
      shared,
      (name) => placed.get(name)!.names.get(placed.get(name)!.first!)!,
      (model) => formOf(model, placed.get(model.name)!.first!),
      (model) => {
        const forms = placed.get(model.name);
        return (forms?.further ?? []).map((key) => ({ ...formOf(model, key), name: forms!.names.get(key)! }));
      },
    ).models;
  }

  /** Union component `name` with its marked variants only. */
  private narrowedForm(name: string): Model {
    let form = this.narrowedForms.get(name);
    if (!form) {
      form = narrowNamedUnion(this.byName.get(name)!, this.publicModels, this.byName);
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
   * Model `name` as `view` reads it. A component of `sent` has its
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
    if (view.sent.has(name)) return this.narrowedForm(name);
    const model = this.byName.get(name);
    if (!model || model.variants || this.aliasesInWork.has(name)) return model;
    const component = unionBehind(name, this.byName);
    if (!component || !view.sent.has(component.union.name)) return model;
    const narrowed = this.narrowedForm(component.union.name);
    const declaredIn = (variants: readonly TypeRef[], field: string, read: (other: string) => Model | undefined) =>
      variants.some((variant) => declaresField(variant, field, read, new Set()));
    this.aliasesInWork.add(name);
    try {
      const read = (other: string): Model | undefined => this.modelIn(view, other);
      return narrowAlias(
        model,
        component.union,
        narrowed,
        (field) =>
          variantPlaceOf(unionVariantsOf(narrowed) ?? [], field, read, (variant) =>
            declaresField(variant, field, read, new Set()),
          ),
        (field) => declaredIn(component.variants, field, (other) => this.byName.get(other)),
      );
    } finally {
      this.aliasesInWork.delete(name);
    }
  }

  /**
   * Whether `view` reads model `name` in another form than the document
   * has, apart from the names of the copies: a component of `sent` that
   * loses a variant, or a model that leads to that component and loses a
   * field or an entry of its mapping with it.
   */
  private changesIn(view: BodyView, name: string): boolean {
    if (view.sent.has(name)) return this.losesVariant(name);
    return this.modelIn(view, name) !== this.byName.get(name);
  }

  /**
   * Fill `reached` and `forms` of a view. The walk reads each component of
   * `sent` with its marked variants only, so it does not reach a model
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
    const members = [...new Set([...view.sent, ...view.reached])].filter((name) => this.changesIn(view, name)).sort();
    const reaching = members.map((member) => dependents(view.reached, (name) => name === member, refsOf));
    view.forms = new Map();
    for (const name of view.reached) {
      const key = members.filter((_, index) => reaching[index].has(name));
      if (key.length > 0) view.forms.set(name, JSON.stringify(key));
      else if (view.named.has(name)) view.forms.set(name, LOSES_NO_VARIANT);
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
 * The union `model` with its marked variants only (`unionVariantsOf`).
 * Three things of a union component follow its variants:
 *
 * - `variants` keeps the variants whose model carries the mark.
 * - The discriminator mapping keeps the entries that name a variant that
 *   stays.
 * - `fields` keeps the fields that the narrowed component can send
 *   (`variantFieldsOf`).
 *
 * An object model that has its variants in its mapping only keeps the
 * entries that name a marked model. It gets no `variants`, and its fields
 * stay: they are the fields that the model adds to the union.
 *
 * `models` holds the models that the variants name, as the document has
 * them.
 */
function narrowNamedUnion(model: Model, publicModels: Set<string>, models: ModelLookup): Model {
  const variants = markedVariants(unionVariantsOf(model) ?? [], publicModels);
  const next: Model = model.variants
    ? { ...model, variants, fields: variantFieldsOf(model, variants, models) }
    : { ...model };
  if (model.discriminator) {
    const kept = new Set(modelNamesOf(variants));
    const mapping = Object.fromEntries(
      Object.entries(model.discriminator.mapping).filter(([, name]) => kept.has(name)),
    );
    next.discriminator = { ...model.discriminator, mapping };
  }
  return next;
}

/**
 * The own `fields` of union component `model`, for a reader that reads the
 * component with `variants` only. The parser gives a union component the
 * properties of each of its inline object variants as optional fields, for
 * an emitter that does not read `Model.variants`. So a field of the
 * component is a field of a variant that is an object model, and it leaves
 * with the variants that declare it:
 *
 * - A field stays when one of `variants` is an object model that declares
 *   a field of its name. It stays as the document has it.
 * - A field leaves when only variants that left declare a field of its
 *   name. The narrowed component has no place for its value.
 * - A field that no variant of the component declares stays in its place.
 *   The parser makes no such field. An IR that was made by hand can have
 *   one, and that field is then a property of the component itself. A
 *   variant that is a union gives the component no field, as in the
 *   parser, so the run does not read the variants of such a variant.
 *
 * The fields that stay are in the order in which `variants` declare them:
 * the fields of the first variant, then the new fields of the next one. The
 * parser merges the properties in that order. A variant that left can
 * declare a property first, so the order of the document can be another
 * one.
 *
 * Thus the component has the fields that the parser gives for the same
 * document with the other variants deleted by hand from the union. The
 * result is `model.fields` itself when no variant left.
 *
 * The IR does not say which variants the parser merged: it merges the
 * properties of an inline variant, and not those of a `$ref`. So a field
 * that only an inline variant that left gave stays when a variant that
 * stays declares its name too. The narrowed component can send that field.
 *
 * Example: `NewPet` is `oneOf` of two inline objects. One declares `breed`
 * and carries the mark, and the other one declares `indoor`. The parser
 * gives `NewPet` the fields `breed` and `indoor`. With the first variant
 * only, `NewPet` has the field `breed`.
 */
function variantFieldsOf(model: Model, variants: readonly TypeRef[], models: ModelLookup): Field[] {
  const written = model.variants ?? [];
  if (variants.length === written.length) return model.fields;
  const read = (name: string): Model | undefined => models.get(name);
  // Only a variant that is an object model gives the component a field.
  const placeAmong = (among: readonly TypeRef[], name: string): VariantPlace | undefined =>
    variantPlaceOf(among, name, read, (variant) => placeInVariant(variant, name, read) >= 0);
  const kept = model.fields.filter(
    (f) => placeAmong(variants, f.name) !== undefined || placeAmong(written, f.name) === undefined,
  );
  const fields = inVariantOrder(kept, (f) => placeAmong(variants, f.name));
  const same = fields.length === model.fields.length && fields.every((f, i) => f === model.fields[i]);
  return same ? model.fields : fields;
}

/** The place of a field among the variants of a union: the index of the variant that declares it, and the place of the field in that variant. */
type VariantPlace = readonly [variant: number, field: number];

/**
 * The place of field `name` in the object model that `variant` names, or
 * `-1`: the model does not declare it, or `variant` names no object model
 * (a union, a model that the document does not have, a type that is no
 * model). `read` gives the model of a name.
 */
function placeInVariant(variant: TypeRef, name: string, read: (name: string) => Model | undefined): number {
  const declarer = read(variantModelName(variant) ?? '');
  return declarer && !declarer.variants ? declarer.fields.findIndex((f) => f.name === name) : -1;
}

/**
 * The place of field `name` among `variants`: the first variant that
 * declares it (`declares`), and the place of the field in the object model
 * of that variant (`placeInVariant`). The result is `undefined` when no
 * variant declares the field. A field that its variant does not declare
 * itself has the place `0` there: a field of a base, for example.
 */
function variantPlaceOf(
  variants: readonly TypeRef[],
  name: string,
  read: (name: string) => Model | undefined,
  declares: (variant: TypeRef) => boolean,
): VariantPlace | undefined {
  const at = variants.findIndex(declares);
  return at < 0 ? undefined : [at, Math.max(0, placeInVariant(variants[at], name, read))];
}

/**
 * `fields` in the order in which the variants of a union declare them: the
 * fields of the first variant, then the new fields of the next one. That is
 * the order in which the parser merges the properties of the variants into
 * a union component, and into an alias of it. `placeOf` gives the place of
 * a field (`variantPlaceOf`). A field without a place stays where it is,
 * and two fields with one place keep their order.
 */
function inVariantOrder(fields: readonly Field[], placeOf: (field: Field) => VariantPlace | undefined): Field[] {
  const places = new Map<Field, VariantPlace>();
  for (const f of fields) {
    const place = placeOf(f);
    if (place) places.set(f, place);
  }
  const ordered = fields
    .filter((f) => places.has(f))
    .sort((a, b) => places.get(a)![0] - places.get(b)![0] || places.get(a)![1] - places.get(b)![1]);
  let next = 0;
  return fields.map((f) => (places.has(f) ? ordered[next++] : f));
}

// ---------------------------------------------------------------------------
// What the parser reads from the body
// ---------------------------------------------------------------------------

/** The models of a spec by name: those of the document, or those of the result. */
type ModelLookup = ReadonlyMap<string, Model>;

/** What a body says about a member of a body group (`narrowBodyGroups`). */
interface BodyFields {
  /** Whether the narrowed body has a field of that name (`bodyHasField`). */
  sends(name: string): boolean;
  /** The field that the parser read the member from, in the body of the document (`declaredBodyField`). */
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
 *   (`followBodyOwnedQueryParams`).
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
      was: (name) => declaredBodyField(written.requestBody, name, documentModels),
      now: (name) => declaredBodyField(op.requestBody, name, narrowedModels),
      nameNow: (name) => copies.get(name) ?? name,
      typeNow: (type) => renameRef(type, copies),
    },
    changes,
  );
  return followBodyOwnedQueryParams(
    groups,
    bodyOwnedQueryParamNames(written, documentModels),
    bodyOwnedQueryParamNames(groups, narrowedModels),
    omit,
  );
}

/**
 * Whether a request body has a field named `name`: a field of its model,
 * or a field of a variant of the union that it is. A union component is
 * read by its variants: its own `fields` hold the properties of its inline
 * variants only, and they follow its variants (`variantFieldsOf`). A model
 * that composes a union has its own fields too (`BodyModel.own`). A body
 * that is not a model or a union has no field, and an
 * operation without `requestBody` has none. A model on the path is not read
 * again, so a union that names itself ends.
 *
 * Two readers ask this one function what a body can send: the members of a
 * body group (`narrowBodyGroups`), and the names of a hint
 * (`unsentHintNames`).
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
 * those fields (`ownFieldsOf`): each value of the body has a place for a
 * field that the model adds. `sharedBodyFieldNames` reads the same list,
 * so the members of a body group and the query parameters that a body owns
 * get one answer. The own `fields` of a union component are not in `own`:
 * they hold the properties of its inline variants only.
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
  return {
    model: component.union,
    variants: component.variants,
    path: new Set([...path, ...names]),
    own: ownFieldsOf(component, models),
  };
}

/**
 * The operation with each variant of each of its groups given to `narrow`.
 * `narrow` gets the variant and its group. It
 * returns the members that stay, or `undefined` for a variant that
 * leaves. A variant without a member leaves too. A variant keeps the
 * `optionalParameters` that name a member that stays. A group without a
 * variant leaves, and an operation without a group has no `parameterGroups`.
 * `changes` gets each group that stays with another shape (`shapeChanges`).
 */
function narrowGroups(
  op: Operation,
  narrow: (variant: ParameterGroupVariant, group: ParameterGroup) => Parameter[] | undefined,
  changes: GroupChanges,
): Operation {
  if (!op.parameterGroups) return op;
  let touched = false;
  const groups = op.parameterGroups.flatMap((group) => {
    const variants = group.variants.flatMap((variant): ParameterGroupVariant[] => {
      const members = narrow(variant, group);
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
 * parameters of the operation. `ParameterGroup.kind` says which of the two
 * a group is (`isBodyGroupMember`), so an IR that was written to JSON and
 * read again gives the same groups.
 *
 * A member that is a field of the body stays only when the body that
 * `requestBody` is read from has a field of its name (`BodyFields.sends`).
 * The members of one variant of a group go together. So a variant of the
 * group leaves with a member that leaves, unless `optionalParameters` names
 * that member.
 *
 * A member that stays has the type that the parser gives it for the
 * narrowed body. The parser reads a member from the field of the body that
 * it names (`declaredBodyField`): in a union body, the field of the last
 * variant that declares it. When that is the model that the
 * parser read it from in the document, or the copy of that model, the
 * member stays as written. Only a model that its type names follows the
 * copy that the narrowed body reads (`BodyFields.typeNow`): a member
 * `friend: NewPet` of `Dog` becomes `friend: NewPetPublicClient`, as the
 * field of the variant does. When it is another model, the member gets the
 * type and the doc text of the field of that model. That holds for each
 * body: a `oneOf`, an `anyOf`, and a body that is one model.
 *
 * Example: the body is `oneOf: [Dog, Cat]`, only `Dog` carries the mark, and
 * the group `pet` has the variants `dog: [breed]` and `cat: [indoor]`. The
 * narrowed body is `Dog`, which has no field `indoor`. So the group `pet`
 * keeps `dog: [breed]` only.
 */
function narrowBodyGroups(op: Operation, body: BodyFields, changes: GroupChanges): Operation {
  return narrowGroups(
    op,
    (variant, group) => {
      const optional = new Set(variant.optionalParameters ?? []);
      let complete = true;
      const members = variant.parameters.flatMap((member): Parameter[] => {
        if (!isBodyGroupMember(op, group, member)) return [member];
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
 *   whole, for example. In pass 3 it is a group that keeps a member with an
 *   omitted name: a path parameter. The changed group then gets the wrapper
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
 * The operation with its body groups as pass 3 leaves the body. A member of
 * a group of `x-mutually-exclusive-body-groups` is a field of the body, and
 * pass 3 removes an omitted field from each body model. So the member
 * leaves by its name, as an omitted name leaves `exposedParams` of a hint.
 * The variant stays with its other members, as a variant model stays
 * without the field. A member that stays has the type of the field of the
 * stripped model: a model that its type names follows the copy without the
 * omitted fields (`renames`), as pass 2 does for the copies of the narrowed
 * body (`BodyFields.typeNow`). A union that its type writes inline loses a
 * discriminator on an omitted field, as the union of the field does
 * (`withoutOmittedDiscriminators`).
 *
 * A member of a group of `x-mutually-exclusive-parameter-groups` is a
 * parameter of the operation, not a field of the body
 * (`isBodyGroupMember`). Its type stays as written. It leaves the group
 * when its parameter leaves the operation (`omittedParameters`), by the
 * same rule: the variant stays with its other members. A member that is a
 * parameter that stays, a path parameter for example, stays with an
 * omitted name too.
 *
 * `op` is the operation with its parameters as pass 2 leaves them. The
 * run removes the parameters from the lists after this step
 * (`omitParameters`), because this step reads the lists to find the
 * parameter of a member (`parameterOfMember`).
 */
function omitGroupMembers(
  op: Operation,
  omit: Set<string>,
  renames: ReadonlyMap<string, string>,
  changes: GroupChanges,
): Operation {
  const leaving = omittedParameters(op, omit);
  return narrowGroups(
    op,
    (variant, group) =>
      variant.parameters.flatMap((member): Parameter[] => {
        if (!isBodyGroupMember(op, group, member)) {
          if (!omit.has(member.name)) return [member];
          const parameter = parameterOfMember(op, member);
          return parameter === undefined || leaving.has(parameter) ? [] : [member];
        }
        if (omit.has(member.name)) return [];
        const type = withoutOmittedDiscriminators(renameRef(member.type, renames), omit);
        return [type === member.type ? member : { ...member, type }];
      }),
    changes,
  );
}

/**
 * The operation with each query parameter that its narrowed body gets or
 * loses in the other list. On a `POST`, `PUT` or `PATCH`, the parser moves
 * a query parameter to `bodyOwnedQueryParams` when each value of the body
 * has a property of its name: the value then goes in the body only. The
 * parser reads the schema for that. The run has the models, and it asks
 * them the same question two times (`bodyOwnedQueryParamNames`): `wasOwned`
 * holds the names for the body of the document, and `nowOwned` those for
 * the narrowed body.
 *
 * Only a parameter whose answer changes moves:
 *
 * - A name in `wasOwned` and not in `nowOwned`: the parameter of
 *   `bodyOwnedQueryParams` goes back to `queryParams`. The narrowed body
 *   has no field for its value. Example: the run drops the JSON body
 *   `oneOf: [Cat, Bird]`, which owns the query parameter `indoor`. The form
 *   body `Dog` has no field `indoor`, so `indoor` is a query parameter
 *   again.
 * - A name in `nowOwned` and not in `wasOwned`: the parameter of
 *   `queryParams` goes to `bodyOwnedQueryParams`. Example: the body is
 *   `oneOf: [Dog, Cat]`, only `Dog` declares `breed`, and only `Dog`
 *   stays. Each value of the narrowed body has the field `breed`, so the
 *   value of `breed` goes in the body only.
 *
 * A parameter that moves gets its place in the document in the other list
 * (`splitQueryParams`, which reads `Operation.queryParamOrder`).
 *
 * A parameter whose answer does not change stays where the parser put it.
 * That holds where the models do not give the answer of the schema
 * (`sharedBodyFieldNames`): a body model that holds the fields of each
 * branch of a `oneOf` keeps its lists while it is the body before and after
 * the narrow step. It holds for a run over a surface of an earlier run too:
 * pass 3 of that run removed an omitted field from the body, and that is
 * not a change of this run.
 *
 * The limit: the models do not tell a field of one branch of such a model
 * from a field of each value. When the narrow step leaves such a model as
 * the body, and the body of the document was another body, the run moves a
 * parameter with the name of a field of one branch to
 * `bodyOwnedQueryParams`. The parser leaves that parameter in `queryParams`
 * for the same document with the unmarked variants deleted by hand.
 *
 * A parameter that the iterator of the operation sends stays in
 * `queryParams` (`iteratorParameterNames`). The parser reads the pagination
 * from the query parameters of the document, and the run does not read it
 * again. An emitter sends those parameters in the URL of each page, so the
 * run does not move them to the body, as pass 3 does not remove them.
 *
 * A parameter that pass 3 removes from the operation never goes back to
 * `queryParams` (`omittedParameters`, the one function that says which
 * parameters leave): a parameter of `bodyOwnedQueryParams` whose name is in
 * `omit` (`omitFields`). A public client must not send that value, and an
 * emitter does not write a parameter of `bodyOwnedQueryParams` into the
 * URL. So this function puts no such name into a list that an emitter
 * sends, and pass 3 then removes the parameter (`omitParameters`). Example:
 * the dropped JSON body owns the query parameter `client_secret`, and the
 * form body that stays has no such field. With
 * `omitFields: ['client_secret']`, `client_secret` stays in
 * `bodyOwnedQueryParams` here, and the operation of the result has no such
 * parameter.
 */
function followBodyOwnedQueryParams(
  op: Operation,
  wasOwned: ReadonlySet<string>,
  nowOwned: ReadonlySet<string>,
  omit: ReadonlySet<string>,
): Operation {
  const iterator = iteratorParameterNames(op);
  const leaving = omittedParameters(op, omit);
  return splitQueryParams(op, (param, owned) => {
    const { name } = param;
    if (wasOwned.has(name) === nowOwned.has(name)) return owned;
    if (nowOwned.has(name)) return owned || !iterator.has(name);
    return owned && leaving.has(param);
  });
}

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

/**
 * The marked variants of each union that a request body of `op` is, in each
 * media type (`bodyTypeRefsOf`). `publicModels` holds the names of the
 * models that carry the mark.
 *
 * A public-client run keeps an operation with no mark of its own when this
 * list is not empty (pass 1). In such an operation, `narrowHint` keeps the
 * `split` wrappers whose `targetVariant` names one of these names, and no
 * other. `validateSplitTargets` asks the same function, so the check and the
 * narrow step read one list.
 */
export function markedVariantNamesOf(
  op: Operation,
  modelsByName: ReadonlyMap<string, Model>,
  publicModels: ReadonlySet<string>,
): string[] {
  return bodyTypeRefsOf(op).flatMap((ref) => {
    const union = bodyUnionOf(ref, modelsByName);
    return union ? modelNamesOf(union.variants).filter((name) => publicModels.has(name)) : [];
  });
}

/**
 * Whether the IR holds each variant of the union that a body is: an inline
 * union, or a union component with `variants`, by its name or through a
 * model that leads to it. An object model that has its variants in its
 * discriminator mapping only is the other union of `bodyUnionOf`
 * (`unionVariantsOf`). The public-client run narrows it by that mapping.
 * But the mapping can name a part of the variants only: a second union of
 * the component has its variants in the fields, and a `mapping` of the
 * keyword can leave a variant out.
 */
function holdsEachVariant(union: BodyUnion): boolean {
  return union.inline !== undefined || union.named?.variants !== undefined;
}

/**
 * The models that a request body of `op` is, in a media type where the body
 * is one model and the IR does not hold each variant of it
 * (`holdsEachVariant`).
 *
 * The parser reads some unions as one object model: `allOf` with a `oneOf`
 * member, `properties` beside `oneOf`, `oneOf` beside `allOf`. The variants
 * are then in `discriminator.mapping` only, or the model holds their fields
 * and no name of a variant. So no reader of the IR can tell each variant of
 * such a body from another model. `validateSplitTargets` thus accepts each
 * model of the spec as the `targetVariant` of a wrapper of an operation
 * with such a body.
 */
export function wholeModelBodiesOf(op: Operation, modelsByName: ReadonlyMap<string, Model>): string[] {
  return bodyTypeRefsOf(op).flatMap((ref) => {
    const union = bodyUnionOf(ref, modelsByName);
    if (union && holdsEachVariant(union)) return [];
    const name = variantModelName(ref);
    return name === undefined ? [] : [name];
  });
}

/**
 * The models that a request body of `op` sends as a variant, by name, as the
 * IR holds them. A `split` wrapper of `op` names one of them in its
 * `targetVariant`.
 *
 * - A body that is a union (`bodyUnionOf`) gives the model of each variant.
 *   A variant that is a union too gives its name and the models of its own
 *   variants. The name of the union component that the body refers to is
 *   not a variant of the body.
 * - A body that is one model and not a union gives that model. The IR holds
 *   no other variant of such a body (`wholeModelBodiesOf`).
 * - Each other body gives no name: an array, a primitive, a union with no
 *   variant that is a model.
 *
 * The function reads each media type of the body (`bodyTypeRefsOf`), as
 * `markedVariantNamesOf` does. Thus each name of that list is in the result.
 * `validateSplitTargets` reads the result to find a wrapper that names no
 * variant.
 */
export function splitTargetNamesOf(op: Operation, modelsByName: ReadonlyMap<string, Model>): string[] {
  const names = new Set<string>();
  // The unions already read. A union component can name itself through a variant.
  const read = new Set<Model | UnionType>();
  const readVariants = (union: BodyUnion): void => {
    const self = union.named ?? union.inline;
    if (!self || read.has(self)) return;
    read.add(self);
    for (const variant of union.variants) {
      const name = variantModelName(variant);
      if (name !== undefined) names.add(name);
      const nested = bodyUnionOf(variant, modelsByName);
      if (nested) readVariants(nested);
    }
  };
  for (const ref of bodyTypeRefsOf(op)) {
    const union = bodyUnionOf(ref, modelsByName);
    if (union && holdsEachVariant(union)) {
      readVariants(union);
      continue;
    }
    const name = variantModelName(ref);
    if (name !== undefined) names.add(name);
  }
  return [...names];
}

/**
 * The hint of a kept operation. `keptVariantNames` is absent for an
 * operation that carries the mark: it keeps each wrapper as written. Each
 * other operation keeps the wrappers whose `targetVariant` names one of
 * `keptVariantNames`.
 *
 * `modelNames` holds the name of each model of the spec. `matchSplitTarget`
 * reads the `targetVariant` against them, as the check of the wrappers and
 * the snippets do: a model with that name, or the one model that differs
 * from it only in case. Thus a marked variant in another case stays, as in
 * a full run, and the wrapper keeps the name as written. A name that is
 * the name of another model of the spec names that model, and not the
 * variant: an exact name comes before a name in another case. The copies
 * of the run have no name in this pass, so the function reads the models
 * of the spec only: the check of the wrappers, which has the surface,
 * stops a wrapper of such an operation that names a copy.
 */
function narrowHint(
  hint: OperationHint,
  keptVariantNames: Set<string> | undefined,
  modelNames: readonly string[],
  omit: Set<string>,
): OperationHint {
  const next: OperationHint = { ...hint };
  if (hint.split) {
    const stays = (s: SplitHint): boolean => {
      if (keptVariantNames === undefined) return true;
      const model = matchSplitTarget(s.targetVariant, modelNames);
      return model !== undefined && keptVariantNames.has(model);
    };
    next.split = hint.split.filter(stays).map((s) => narrowSplit(s, omit));
  }
  if (hint.inferFromClient) next.inferFromClient = hint.inferFromClient.filter((f) => !omit.has(f));
  if (hint.defaults) next.defaults = withoutKeys(hint.defaults, omit);
  return next;
}

/**
 * The names of `hint` that left the operation with its unmarked variants.
 * `written` is an operation kept through its variants as the document has
 * it, with the models of the document. `op` is the same operation after
 * pass 2, with the models of that pass.
 *
 * A hint names fields and parameters of its operation in six lists:
 * `defaults` and `inferFromClient` of the hint, and `defaults`,
 * `inferFromClient`, `exposedParams` and `optionalParams` of each `split`
 * wrapper. An emitter sends a value for a name of `defaults` and of
 * `inferFromClient` with each call, and it writes a method parameter for a
 * name of `exposedParams`. A name is in the result when these two
 * statements are true:
 *
 * - A request body of `written` has a field of the name, in one of its
 *   media types (`bodyHasField`). For a union, that is a field of one of
 *   its variants.
 * - `op` has no place for the name. No request body of `op` has a field of
 *   the name, in a media type that stays: for a union, no variant that
 *   stays declares it. And no parameter of `op` has the name, in each
 *   location (`listedParameters`): a path parameter, a query parameter, a
 *   header, a cookie.
 *
 * So the name is the name of a field that only variants that left declare,
 * or only a media type that the run dropped. Its value is a value of a
 * variant that is not public. Each such name leaves the hint as a name of
 * `omitFields` does (`narrowHint`), in each of the six lists.
 *
 * A name that no request body of `written` declares stays. The consumer
 * wrote it for a value that the document does not declare, and no variant
 * that left declares it. The hint of an operation that carries the mark
 * itself stays as written: its body has every variant.
 *
 * A second run finds no such name: the body of its input has the variants
 * that stay only.
 *
 * Example: the body is `oneOf: [Dog, Cat]`, only `Dog` carries the mark,
 * and only `Cat` declares `indoor`. The hint has
 * `defaults: { indoor: true, breed: 'x' }` and
 * `inferFromClient: ['indoor', 'client_id']`. The narrowed body is `Dog`,
 * so the result is `indoor`. The hint becomes `defaults: { breed: 'x' }`
 * and `inferFromClient: ['client_id']`.
 */
function unsentHintNames(
  hint: OperationHint,
  written: Operation,
  documentModels: ModelLookup,
  op: Operation,
  narrowedModels: ModelLookup,
): Set<string> {
  const listed = (lists: OperationHint | SplitHint): string[] => [
    ...Object.keys(lists.defaults ?? {}),
    ...(lists.inferFromClient ?? []),
    ...('exposedParams' in lists ? (lists.exposedParams ?? []) : []),
    ...('optionalParams' in lists ? (lists.optionalParams ?? []) : []),
  ];
  const sends = (sender: Operation, models: ModelLookup, name: string): boolean =>
    bodyTypeRefsOf(sender).some((body) => bodyHasField(body, name, models));
  const parameters = new Set([...listedParameters(op)].map((p) => p.name));
  const left = (name: string): boolean =>
    sends(written, documentModels, name) && !sends(op, narrowedModels, name) && !parameters.has(name);
  return new Set([hint, ...(hint.split ?? [])].flatMap(listed).filter(left));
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

/** Each hint with its `split` wrappers on the copies of `renames` (`renameSplitTargets`). */
function renameHintTargets(
  hints: Record<string, OperationHint>,
  renames: ReadonlyMap<string, string>,
  modelNames: readonly string[],
): Record<string, OperationHint> {
  return Object.fromEntries(
    Object.entries(hints).map(([key, hint]) => [key, renameSplitTargets(hint, renames, modelNames)]),
  );
}

/**
 * The hint with each `split` wrapper on the copy of its target variant, when
 * `renames` has one. `modelNames` holds the name of each model before the
 * rename, and the name of each copy that the rename makes. `matchSplitTarget`
 * reads the `targetVariant` against them. So a wrapper that names its
 * variant in another case moves to the copy as the name of the document
 * does, and a wrapper that names a copy keeps that name: the name of a model
 * comes before a model that differs from it only in case. A wrapper whose
 * variant has no copy keeps its `targetVariant` as written.
 */
function renameSplitTargets(
  hint: OperationHint,
  renames: ReadonlyMap<string, string>,
  modelNames: readonly string[],
): OperationHint {
  if (!hint.split) return hint;
  return {
    ...hint,
    split: hint.split.map((s) => {
      const copy = renames.get(matchSplitTarget(s.targetVariant, modelNames) ?? s.targetVariant);
      return copy === undefined ? s : { ...s, targetVariant: copy };
    }),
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

/**
 * Every model that `refs` name, at any depth of `nullable`, union, array
 * and map wrapper. A union names the models of its variants, and each model
 * that its discriminator mapping names. A mapping can name a model that is
 * no variant of the union: the document can send a value of the
 * discriminator to another schema. Such an entry is a reference too, as an
 * entry of the mapping of a union component is (`referencedModelNames`). So
 * each walk of the run reads one list of references: the readers as
 * written, the views of pass 2, and the closure of pass 3. A reference of
 * a new form then follows a copy (`renameRef`) exactly where a walk read
 * it.
 */
function modelNamesIn(refs: readonly TypeRef[]): string[] {
  const names: string[] = [];
  const read = (ref: TypeRef): void => {
    if (ref.kind === 'model') names.push(ref.name);
    else if (ref.kind === 'nullable') read(ref.inner);
    else if (ref.kind === 'array') {
      for (const item of ref.prefixItems ?? []) read(item);
      read(ref.items);
    } else if (ref.kind === 'map') {
      if (ref.keyType) read(ref.keyType);
      read(ref.valueType);
    } else if (ref.kind === 'union') {
      for (const variant of ref.variants) read(variant);
      names.push(...Object.values(ref.discriminator?.mapping ?? {}));
    }
  };
  for (const ref of refs) read(ref);
  return names;
}

/**
 * The models that `model` refers to: in its fields, its variants, its bases
 * and its discriminator mapping. The mapping of a union that a field or a
 * variant writes inline is in the list too (`modelNamesIn`).
 */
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
 * (`BodyViews`), and pass 3 asks which models that a body reaches change
 * with a model that declares an omitted field (`stripOmittedFields`).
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
 *
 * Pass 2 can give a model more forms than one. `further` gives each such
 * form of a model, as a copy with a name of its own. Those copies come
 * after the model and its first new form, in the order of `further`. A
 * model that is not in `changed` can have such copies too: it then stays
 * as it is.
 */
function withNewForms(
  models: Model[],
  changed: ReadonlySet<string>,
  shared: ReadonlySet<string>,
  copyName: (name: string) => string,
  rebuild: (model: Model, renames: ReadonlyMap<string, string>) => Model,
  further?: (model: Model) => Model[],
): { models: Model[]; renames: Map<string, string> } {
  const renames = new Map<string, string>();
  for (const name of changed) {
    if (shared.has(name)) renames.set(name, copyName(name));
  }
  const out: Model[] = [];
  for (const model of models) {
    if (changed.has(model.name)) {
      // A shared model stays as it was for its other readers; its copy follows it.
      if (renames.has(model.name)) out.push(model);
      out.push({ ...rebuild(model, renames), name: renames.get(model.name) ?? model.name });
    } else {
      out.push(model);
    }
    if (further) out.push(...further(model));
  }
  return { models: out, renames };
}

/**
 * The models the kept operations reach through anything but a request body:
 * parameters, responses, errors, pagination, headers and callbacks, and
 * transitively the fields, variants, bases and discriminator mappings of
 * those. A model in this set that a request body reaches too is shared
 * with a response and must not lose a field in place.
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
 * `kept` holds each operation without the parameters that pass 3 removes
 * (`omitParameters`). Such a parameter is not on the surface, so it is not
 * a reader.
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
 * The names of the query parameters that the iterator of the operation
 * sends: `param` and `limitParam` of `Operation.pagination`. The parser
 * read `response` for that iterator, and an emitter sends the two in the
 * URL of each page. So such a parameter stays a query parameter: pass 2
 * does not move it to the body (`followBodyOwnedQueryParams`), and pass 3
 * does not remove it (`omittedParameters`).
 */
function iteratorParameterNames(op: Operation): Set<string | undefined> {
  return new Set([op.pagination?.param, op.pagination?.limitParam]);
}

/**
 * The parameters of `op` that a public client never sends: each query,
 * header and cookie parameter with a name of `omitFields` (`omit`), in
 * `queryParams`, `bodyOwnedQueryParams`, `headerParams` and `cookieParams`.
 * A required parameter is one of them, as a required field of a body is.
 * This function is the one place that says which parameters leave: the
 * lists (`omitParameters`) and the groups (`omitGroupMembers`) ask it.
 *
 * A name is compared as pass 3 compares the name of a field: as written, in
 * each location. So the header `Client-Secret` does not have the name
 * `client-secret`.
 *
 * Two kinds of parameter stay, also with such a name. The operation cannot
 * do its work without them:
 *
 * - A path parameter. The URL has no value without it.
 * - A query parameter that `pagination` names: `param` or `limitParam`. The
 *   iterator of the operation sends it, and the parser read `response` for
 *   that iterator.
 */
function omittedParameters(op: Operation, omit: ReadonlySet<string>): Set<Parameter> {
  const leaving = new Set<Parameter>();
  if (omit.size === 0) return leaving;
  const pages = iteratorParameterNames(op);
  for (const p of op.queryParams) if (omit.has(p.name) && !pages.has(p.name)) leaving.add(p);
  for (const p of [...(op.bodyOwnedQueryParams ?? []), ...op.headerParams, ...(op.cookieParams ?? [])]) {
    if (omit.has(p.name)) leaving.add(p);
  }
  return leaving;
}

/**
 * The parameter of `op` that a member of a group of
 * `x-mutually-exclusive-parameter-groups` is. The parser puts the object of
 * the parameter into the group, so the member is that parameter when a list
 * of `op` holds the object (`listedParameters`).
 *
 * An IR that was written to JSON and read again does not share the objects:
 * the member is a copy. The parameter is then the one that the parser gives
 * a member of that name: the last parameter of the name, in the order path,
 * query, header, cookie. So the run gives such an IR the groups that it
 * gives the IR of the parser. The result is `undefined` when `op` has no
 * parameter of that name.
 */
function parameterOfMember(op: Operation, member: Parameter): Parameter | undefined {
  if (listedParameters(op).includes(member)) return member;
  return [...op.pathParams, ...op.queryParams, ...op.headerParams, ...(op.cookieParams ?? [])]
    .filter((p) => p.name === member.name)
    .pop();
}

/**
 * The operation without the parameters that a public client never sends
 * (`omittedParameters`). Such a parameter leaves `queryParams`,
 * `bodyOwnedQueryParams`, `headerParams` and `cookieParams`, so no emitter
 * writes it into the URL, a header or a cookie.
 *
 * The operation is returned as it is when no parameter leaves. An optional
 * list that loses each parameter is `undefined`, as the parser writes it.
 * `queryParamOrder` loses the name of a query parameter that leaves, and
 * the key leaves when one of the two lists of query parameters is empty
 * (`settleQueryParamOrder`). So the key holds no name of `omitFields` that
 * no list holds.
 *
 * A parameter of the operation can be a member of a group of
 * `x-mutually-exclusive-parameter-groups`. The member leaves its group in
 * `omitGroupMembers`, which the run asks before this function.
 *
 * The run also asks this function for the readers of a model, in pass 2
 * (`namesReadAsWritten`) and in pass 3 (`responseReachableNames`). So the
 * run reads each model as it reads the model for the same document without
 * those parameters.
 *
 * Example: `GET /token` declares the query parameters `client_secret` and
 * `code`, and the header `client_secret`. With
 * `omitFields: ['client_secret']`, `queryParams` is `[code]` and
 * `headerParams` is `[]`.
 */
function omitParameters(op: Operation, omit: ReadonlySet<string>): Operation {
  const leaving = omittedParameters(op, omit);
  if (leaving.size === 0) return op;
  const without = (list: Parameter[]): Parameter[] => {
    const kept = list.filter((p) => !leaving.has(p));
    return kept.length === list.length ? list : kept;
  };
  const queryParams = without(op.queryParams);
  const bodyOwned = op.bodyOwnedQueryParams && without(op.bodyOwnedQueryParams);
  const headerParams = without(op.headerParams);
  const cookieParams = op.cookieParams && without(op.cookieParams);
  if (
    queryParams === op.queryParams &&
    bodyOwned === op.bodyOwnedQueryParams &&
    headerParams === op.headerParams &&
    cookieParams === op.cookieParams
  ) {
    return op;
  }
  const next: Operation = { ...op, queryParams, headerParams };
  if (bodyOwned !== op.bodyOwnedQueryParams) next.bodyOwnedQueryParams = bodyOwned?.length ? bodyOwned : undefined;
  if (cookieParams !== op.cookieParams) next.cookieParams = cookieParams?.length ? cookieParams : undefined;
  return settleQueryParamOrder(next);
}

/**
 * The models of which `models` hold a narrowed copy, read from the models
 * themselves. `models` are the models after pass 2. Pass 3 asks this
 * function in each run, to give the copy without the omitted fields of
 * such a model the second name (`CopyNames.strippedCopyOf`). Thus it reads
 * a copy that an earlier run made as it reads a copy that pass 2 of this
 * run made.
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
 * A further narrowed copy of a model has another name
 * (`CopyNames.furtherCopyOf`), and the models can hold such copies without
 * the copy `<Name>PublicClient`: the model has no first form then
 * (`BodyViews`). So a model with the name of a further copy of `<Name>` is
 * read in the same way, by the same three statements (`copyOrigins`).
 * A reference to a further copy is read as a reference to its model
 * (`writtenNames`).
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
): Set<string> {
  const narrowed = new Set<string>();
  const byName = new Map(models.map((m) => [m.name, m]));
  // Each model with the name of a narrowed copy, beside each model that the name gives
  // (`copyOrigins`). One name can give two models: the name of a further copy ends with the suffix
  // when the name of its last component does (`DenPublicClientForNewPetPublicClient`). So each
  // reading is tried, and the content decides.
  const candidates = models.flatMap((copy): [Model, Model][] => {
    if (readAsWritten.has(copy.name)) return [];
    return copyOrigins(copy.name, byName, [PUBLIC_CLIENT_COPY_SUFFIX]).map((origin) => [copy, byName.get(origin)!]);
  });
  if (candidates.length === 0) return narrowed;

  const reached = reachableModelNames(modelNamesIn(narrowedEntries), (name) => byName.get(name));
  const written = writtenNames(byName);
  const contentOf = (model: Model): Model => renameModelRefs({ ...model, name: '' }, written);
  const writtenName = (name: string): string => written.get(name) ?? name;
  // Model `alias`, which leads to the union `union`, as a reader that reads the union as `to` reads it (`BodyViews.modelIn`).
  const declaredIn = (variants: readonly TypeRef[], field: string): boolean =>
    variants.some((v) => declaresField(v, field, (name) => byName.get(name), new Set()));
  const aliasFor = (alias: Model, union: Model, to: UnionComponent): Model =>
    narrowAlias(
      alias,
      union,
      to.union,
      (field) =>
        variantPlaceOf(
          to.variants,
          field,
          (name) => byName.get(name),
          (v) => declaresField(v, field, (name) => byName.get(name), new Set()),
        ),
      (field) => declaredIn(unionVariantsOf(union) ?? [], field),
      writtenName,
    );
  for (const [copy, model] of candidates) {
    if (!reached.has(copy.name)) continue;
    const behind = unionBehind(model.name, byName);
    const forms = [model];
    if (behind?.union === model) forms.push(narrowNamedUnion(model, publicModels, byName));
    // The copy of a model that leads to a union leads to the form of the
    // union that its body reads, so the model loses what that form lost.
    const to = behind && behind.union !== model ? unionBehind(copy.name, byName) : undefined;
    if (behind && to) forms.push(aliasFor(model, behind.union, to));
    if (forms.some((form) => sameContent(contentOf(form), contentOf(copy)))) narrowed.add(model.name);
  }
  return narrowed;
}

/**
 * Each model name that is the name of a copy, with the name that stands
 * for the model that the copy was made from. For example,
 * `DogPublicClient`, `DogPublicClientAllVariants` and
 * `DogPublicClientForNewPetAndToy` give `Dog` when the models hold `Dog`.
 * Two references name the same model, the copies aside, when the two names
 * give one name here.
 *
 * A name can have more readings than one (`copyOrigins`), and each reading
 * can be the name of a copy again. So the function does not follow one
 * reading: it puts a name and each model that one of its readings gives
 * into one group. Each name of a group gets the shortest name of the
 * group, and then the first one in the order of the names. That is the
 * model that each copy name of the group starts with. Thus a name that a
 * model of the document has by chance does not hide the model that a copy
 * was made from. For example, the document has the component
 * `NewPetPublicClient` and a model `DenPublicClientForNewPet`. The further
 * copy `DenPublicClientForNewPetPublicClient` then gives `Den`, as each
 * reference of that copy to itself does.
 */
function writtenNames(byName: ReadonlyMap<string, Model>): Map<string, string> {
  const suffixes = [PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX, PUBLIC_CLIENT_COPY_SUFFIX];
  const links = new Map<string, string[]>();
  const link = (from: string, to: string): void => void links.set(from, [...(links.get(from) ?? []), to]);
  for (const name of byName.keys()) {
    for (const origin of copyOrigins(name, byName, suffixes)) {
      link(name, origin);
      link(origin, name);
    }
  }
  const written = new Map<string, string>();
  const grouped = new Set<string>();
  for (const start of links.keys()) {
    if (grouped.has(start)) continue;
    const group = [start];
    grouped.add(start);
    for (let at = 0; at < group.length; at++) {
      for (const other of links.get(group[at]) ?? []) {
        if (grouped.has(other)) continue;
        grouped.add(other);
        group.push(other);
      }
    }
    const first = group.reduce((a, b) => (b.length < a.length || (b.length === a.length && b < a) ? b : a));
    for (const name of group) if (name !== first) written.set(name, first);
  }
  return written;
}

/**
 * Each model of `byName` that the name `name` can be a copy of, by one
 * reading of the name:
 *
 * - the name without one of `suffixes` (`PUBLIC_CLIENT_COPY_SUFFIX`,
 *   `PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX`);
 * - each model that the name gives as a further narrowed copy
 *   (`CopyNames.furtherCopyOf`): `<Name>PublicClientFor<A>And<B>` gives
 *   `<Name>` when `byName` has the model `<Name>`, and `<A>` and `<B>` are
 *   union components of `byName` (`namesComponents`).
 *
 * The names of the document decide how many readings a name has. The
 * callers read each of them.
 */
function copyOrigins(name: string, byName: ReadonlyMap<string, Model>, suffixes: readonly string[]): string[] {
  const origins = new Set<string>();
  for (const suffix of suffixes) {
    if (name.endsWith(suffix) && byName.has(name.slice(0, -suffix.length))) origins.add(name.slice(0, -suffix.length));
  }
  const words = `${PUBLIC_CLIENT_COPY_SUFFIX}${FURTHER_COPY_FOR}`;
  for (let at = name.indexOf(words); at > 0; at = name.indexOf(words, at + 1)) {
    const origin = name.slice(0, at);
    if (byName.has(origin) && namesComponents(name.slice(at + words.length), byName)) origins.add(origin);
  }
  return [...origins];
}

/**
 * Whether `text` is the names of one or more union components of `byName`,
 * with the word of `FURTHER_COPY_AND` between two names: `NewPetAndToy`.
 * A union component is a model that is a union by itself
 * (`unionVariantsOf`): a body sends no other model with its marked variants
 * only. The walk reads each place of `text` where a name can start one
 * time, so it ends for each text.
 */
function namesComponents(text: string, byName: ReadonlyMap<string, Model>): boolean {
  const components = [...byName.values()].filter((model) => unionVariantsOf(model)).map((model) => model.name);
  const starts = [0];
  const seen = new Set(starts);
  while (starts.length > 0) {
    const at = starts.pop()!;
    for (const name of components) {
      if (!text.startsWith(name, at)) continue;
      const end = at + name.length;
      if (end === text.length) return true;
      const next = end + FURTHER_COPY_AND.length;
      if (text.startsWith(FURTHER_COPY_AND, end) && !seen.has(next)) {
        seen.add(next);
        starts.push(next);
      }
    }
  }
  return false;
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
 * Whether a union discriminates by a field that pass 3 removes:
 * `discriminator` names a property of `omit` (`omitFields`). A discriminator
 * names a field that each variant of its union has. Pass 3 removes that
 * field from each variant that a request body reaches, so the union of such
 * a body must not keep the discriminator. This is the one test for each
 * kind of union: a union component (`Model.discriminator` of a model with
 * `variants`), and a union that a body entry, a field or a variant writes
 * inline (`UnionType.discriminator`).
 */
function discriminatesByOmittedField(
  discriminator: { property: string } | undefined,
  omit: ReadonlySet<string>,
): boolean {
  return discriminator !== undefined && omit.has(discriminator.property);
}

/**
 * `ref` without the discriminator of each union that discriminates by an
 * omitted field (`discriminatesByOmittedField`), at each depth: through
 * `nullable`, array and map wrappers, and in a variant of a union. The
 * `discriminator` leaves with its mapping. Each other key of the union
 * stays: its variants, `compositionKind`, its limits. A type that has no
 * such union is returned as it is.
 */
function withoutOmittedDiscriminators(ref: TypeRef, omit: ReadonlySet<string>): TypeRef {
  if (ref.kind === 'nullable') {
    const inner = withoutOmittedDiscriminators(ref.inner, omit);
    return inner === ref.inner ? ref : { ...ref, inner };
  }
  if (ref.kind === 'array') {
    return mapArrayChildren(ref, (item) => withoutOmittedDiscriminators(item, omit));
  }
  if (ref.kind === 'map') {
    const valueType = withoutOmittedDiscriminators(ref.valueType, omit);
    const keyType = ref.keyType && withoutOmittedDiscriminators(ref.keyType, omit);
    if (valueType === ref.valueType && keyType === ref.keyType) return ref;
    return { ...ref, valueType, ...(keyType ? { keyType } : {}) };
  }
  if (ref.kind === 'union') {
    const variants = ref.variants.map((v) => withoutOmittedDiscriminators(v, omit));
    const leaves = discriminatesByOmittedField(ref.discriminator, omit);
    if (!leaves && variants.every((v, i) => v === ref.variants[i])) return ref;
    const next: UnionType = { ...ref, variants };
    if (leaves) delete next.discriminator;
    return next;
  }
  return ref;
}

/**
 * `model` without each field with a name of `omit` (`omitFields`). This is
 * the form in which pass 3 reads a model to find the models that a body
 * reaches (`stripOmittedFields`): a field that leaves is not a reference.
 * The result is `model` itself when it declares no such field.
 */
function withoutOmittedFields(model: Model, omit: ReadonlySet<string>): Model {
  const fields = model.fields.filter((f) => !omit.has(f.name));
  return fields.length === model.fields.length ? model : { ...model, fields };
}

/**
 * `model` as a request body has it with `omit` (`omitFields`):
 *
 * - without each field with an omitted name (`withoutOmittedFields`);
 * - without its `discriminator`, when the model is a union component that
 *   discriminates by an omitted field (`discriminatesByOmittedField`). The
 *   mapping leaves with it, and the union keeps its `variants`;
 * - without the discriminator of each such union that a field that stays,
 *   or a variant, writes inline (`withoutOmittedDiscriminators`).
 *
 * The result is `model` itself when it loses nothing, and each key that
 * stays keeps its place.
 *
 * A mapping that leaves still says which models a value of the body can
 * be. So pass 3 finds the models that a body reaches with the mapping
 * (`stripOmittedFields`), and each model that the mapping names loses the
 * omitted fields, as it does without this rule.
 *
 * A model without `variants` can have a discriminator too: it dispatches
 * to the models that its mapping names (an `allOf` with a `oneOf` member).
 * Such a model keeps its discriminator. The mapping is the one place that
 * names its variants, so without it a request body has no variant, and a
 * later run does not reach those models.
 */
function withoutOmitted(model: Model, omit: ReadonlySet<string>): Model {
  const bare = (ref: TypeRef): TypeRef => withoutOmittedDiscriminators(ref, omit);
  const kept = withoutOmittedFields(model, omit);
  const types = kept.fields.map((f) => bare(f.type));
  const sameTypes = types.every((type, i) => type === kept.fields[i].type);
  const variants = model.variants?.map(bare);
  const sameVariants = variants === undefined || variants.every((v, i) => v === model.variants![i]);
  const leaves = model.variants !== undefined && discriminatesByOmittedField(model.discriminator, omit);
  if (sameTypes && sameVariants && !leaves) return kept;
  const next: Model = { ...kept };
  if (!sameTypes) next.fields = kept.fields.map((f, i) => (types[i] === f.type ? f : { ...f, type: types[i] }));
  if (!sameVariants) next.variants = variants;
  if (leaves) delete next.discriminator;
  return next;
}

/**
 * Remove the omitted fields from each model that a request body of the
 * surface reaches. `bodyNames` holds the models that the body entries name,
 * in each media type. A body reaches those models and, transitively, each
 * model that one of them refers to (`reachableModelNames`): a variant, a
 * base, the type of a field, the items of an array, the values of a map, an
 * entry of a discriminator mapping. Thus no model that a body of the result
 * reaches has an omitted field.
 *
 * The walk reads each model without its omitted fields, as the result has
 * it. So it does not reach a model that only an omitted field refers to:
 * that field leaves, and the body then does not read the model.
 *
 * A model also loses a discriminator on an omitted field, and so does a
 * union that one of its fields or variants writes inline (`withoutOmitted`).
 * The variants of the union lose that field, so the discriminator names a
 * field that no variant has. The walk still reads the mapping of such a
 * discriminator: a value of the body can be a value of each model that the
 * mapping names, so each of those models loses the omitted fields too.
 *
 * A model that is also response surface is copied and the copy is stripped
 * instead; `renames` says which, and gives the name of the copy. Each
 * reference that a body reaches then follows the copy: a field
 * `friend: NewPet` of a body model becomes `friend: NewPetPublicClient`.
 * The response keeps the model as written, with its fields.
 *
 * The copy is named `<Name>PublicClient`. Pass 2 gives that name to the
 * narrowed copy of a model. When the models hold that narrowed copy and the
 * model as written must be copied here too, the copy made here is named
 * `<Name>PublicClientAllVariants` (`CopyNames.strippedCopyOf`). `narrowed`
 * holds the models that have a narrowed copy (`narrowedCopiesIn`). No
 * response uses the narrowed copy, so it loses its fields in place and
 * keeps its name. A model has one copy without the omitted fields, and each
 * body that reaches the model as written reads that one copy.
 *
 * The models that change are one closure (`dependents`): a model that
 * loses an omitted field or a discriminator on such a field, and each model
 * that refers to a model that changes. Each of them is copied or changed in
 * place by the step that pass 2 uses too (`withNewForms`). A model that
 * only request bodies read is changed in place and keeps its name.
 *
 * Example: `importPet` carries the mark and sends `NewPet = oneOf [Dog,
 * Cat]`, `Dog` has a field `home: Home`, and `Home` declares `secret`. A
 * response reads `Home`. The body reaches `Home` through the field, so the
 * run makes `HomePublicClient` without `secret`. `Dog` is changed in
 * place, and its field becomes `home: HomePublicClient`.
 */
function stripOmittedFields(
  models: Model[],
  bodyNames: Iterable<string>,
  omit: Set<string>,
  responseReachable: Set<string>,
  copyNames: CopyNames,
  narrowed: ReadonlySet<string>,
): { models: Model[]; renames: Map<string, string> } {
  const byName = new Map(models.map((m) => [m.name, m]));

  // The models that the bodies reach, each read without its omitted
  // fields (`withoutOmittedFields`). A name without a model is a reference
  // that the document does not resolve: it has no field to lose.
  const walked = new Map<string, Model>();
  const read = (name: string): Model | undefined => {
    const model = byName.get(name);
    if (model && !walked.has(name)) walked.set(name, withoutOmittedFields(model, omit));
    return walked.get(name);
  };
  const reached = [...reachableModelNames(bodyNames, read)].filter((name) => byName.has(name));
  // The form of each of those models in a request body: also without a
  // discriminator on an omitted field (`withoutOmitted`).
  const stripped = new Map(reached.map((name) => [name, withoutOmitted(byName.get(name)!, omit)]));

  // A model changes when it loses an omitted field or a discriminator, or
  // when it refers to a model that changes (the reference must then follow
  // the copy). The references are those that the walk read.
  const refs = new Map(reached.map((name) => [name, referencedModelNames(walked.get(name)!)]));
  const needs = dependents(
    reached,
    (name) => stripped.get(name) !== byName.get(name),
    (name) => refs.get(name)!,
  );

  // A shared model stays as it was for the responses, and its copy follows
  // it. No model of `models` has the name of a copy made here: `CopyNames`
  // stops the run when a model of the document has it, and gives the
  // second name when the models hold a narrowed copy of the same model.
  return withNewForms(
    models,
    needs,
    responseReachable,
    (name) => copyNames.strippedCopyOf(name, narrowed.has(name)),
    (model, renames) => renameModelRefs(stripped.get(model.name)!, renames),
  );
}

/**
 * `model` with each of its references on the copies of `renames`: the type
 * of each field, at any depth, `inheritedFrom` of each field, its bases, its
 * variants and its discriminator mapping. Pass 2 and pass 3 each follow
 * every reference of a model, so that no reference of a new form names the
 * model that the form must not read.
 */
function renameModelRefs(model: Model, renames: ReadonlyMap<string, string>): Model {
  return {
    ...model,
    fields: model.fields.map((f) => {
      const type = renameRef(f.type, renames);
      const inheritedFrom = f.inheritedFrom && renameRef(f.inheritedFrom, renames);
      if (type === f.type && inheritedFrom === f.inheritedFrom) return f;
      return { ...f, type, ...(inheritedFrom ? { inheritedFrom } : {}) };
    }),
    ...(model.bases ? { bases: model.bases.map((b) => renameRef(b, renames)) } : {}),
    ...(model.variants ? { variants: model.variants.map((v) => renameRef(v, renames)) } : {}),
    ...(model.discriminator
      ? { discriminator: { ...model.discriminator, mapping: renameMapping(model.discriminator.mapping, renames) } }
      : {}),
  };
}

/**
 * `ref` with every model name that `renames` maps on its copy, at each
 * place where a type names a model: through `nullable`, union, array and
 * map wrappers, and in the discriminator mapping of a union. A type that
 * names no such model is returned as it is.
 */
function renameRef(ref: TypeRef, renames: ReadonlyMap<string, string>): TypeRef {
  if (ref.kind === 'model') {
    const copy = renames.get(ref.name);
    return copy === undefined ? ref : { ...ref, name: copy };
  }
  if (ref.kind === 'nullable') {
    const inner = renameRef(ref.inner, renames);
    return inner === ref.inner ? ref : { ...ref, inner };
  }
  if (ref.kind === 'union') {
    const variants = ref.variants.map((v) => renameRef(v, renames));
    const mapping = ref.discriminator?.mapping;
    const moved = mapping !== undefined && Object.values(mapping).some((name) => renames.has(name));
    if (variants.every((v, i) => v === ref.variants[i]) && !moved) return ref;
    const next: UnionType = { ...ref, variants };
    if (ref.discriminator && mapping) {
      next.discriminator = { ...ref.discriminator, mapping: renameMapping(mapping, renames) };
    }
    return next;
  }
  if (ref.kind === 'array') {
    return mapArrayChildren(ref, (item) => renameRef(item, renames));
  }
  if (ref.kind === 'map') {
    const valueType = renameRef(ref.valueType, renames);
    const keyType = ref.keyType && renameRef(ref.keyType, renames);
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
 * copies. Pass 2 and pass 3 each follow every reference of an entry
 * (`renameRef`), the items of an array body included.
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
