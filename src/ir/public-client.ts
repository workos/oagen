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
 * `extensions`; nothing else in oagen reads it.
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
 *   its variants there, and the narrowed bodies refer to the copy.
 *
 * One union component can need the two copies in one run. The narrowed copy
 * then keeps this suffix, and the stripped copy gets
 * `PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX` (`CopyNames` gives each name).
 */
export const PUBLIC_CLIENT_COPY_SUFFIX = 'PublicClient';

/**
 * The suffix of the stripped copy of a union component, when a body of the
 * same surface sends the narrowed copy of that component:
 * `<Name>PublicClientAllVariants`. The copy has every variant of the
 * component, without the omitted fields.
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
   * `<Name>PublicClientAllVariants` when the model is a union component and
   * a body of the surface sends its copy with the marked variants only (see
   * `PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX`).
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
 * or not — and at least one variant model carries it. An operation that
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
 * - A media type whose body is not a union stays as written.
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
 * A union component can have a reader that takes no narrowing
 * (`namesReadAsWritten`): the body of an operation that carries the mark
 * itself; a parameter, a response, an error, a header or a callback of a
 * kept operation; a model one of those reaches. That reader keeps every
 * variant, and the narrowed bodies refer to a copy named
 * `<Name>PublicClient` that has the marked variants only. A component that
 * only narrowed bodies read is narrowed in place.
 *
 * A service with no kept operation is dropped, as are the document's
 * webhooks: a public client receives none. The models and enums are left in
 * place; the engine prunes them to the ones the kept operations reach, as it
 * does in every run.
 *
 * `omitFields` names the request-body fields a public client never sends.
 * A body model that loses a field and that a response also uses is copied,
 * and the bodies refer to the copy. The copy is named `<Name>PublicClient`
 * too, with one exception: when a body of the surface sends the narrowed
 * copy of the same union component, the narrowed copy keeps that name, and
 * the copy with every variant is named `<Name>PublicClientAllVariants`.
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
  // narrowed. A union component that a reader of the kept surface reads
  // as written (`namesReadAsWritten`) is copied and the copy narrowed: the
  // narrowed bodies refer to the copy, and that reader keeps every variant.
  // A component that only narrowed bodies read is narrowed in place.
  const readAsWritten = namesReadAsWritten(
    keptByService.flatMap(({ kept }) => kept),
    spec.models,
  );
  const copyNames = new CopyNames(documentTypeNames(spec));
  const unions = new UnionNarrower(modelsByName, publicModels, readAsWritten, copyNames);
  const bodiesByService = keptByService.map(({ service, kept }) => ({
    service,
    operations: kept.map((k) => ({ kept: k, op: k.variantNames ? narrowBodies(k.op, unions) : k.op })),
  }));
  let models = unions.apply(spec.models);

  // The parser reads two more properties of an operation from the body that
  // `requestBody` is read from: the members of its body groups, and the
  // query parameters that the body owns. In an operation kept through its
  // variants they follow the narrowed body (`narrowBodyReaders`). The models
  // of the result are complete here, so the run reads each variant as the
  // narrowed bodies read it.
  const narrowedModels = new Map(models.map((m) => [m.name, m]));
  const groupChanges: GroupChanges = new Map();
  let services: Service[] = bodiesByService.map(({ service, operations }) => ({
    ...service,
    operations: operations.map(({ kept, op }) =>
      kept.variantNames ? narrowBodyReaders(kept.op, op, modelsByName, narrowedModels, groupChanges, omit) : op,
    ),
  }));
  services = separateChangedGroups(services, groupChanges);

  // Pass 3: the fields a public client never sends. A body model that a
  // response also uses is copied and the copy is stripped. Pass 2 and this
  // pass can each need a copy of one union component, so they ask one
  // `CopyNames` for the names.
  if (omit.size > 0) {
    const current = new Map(models.map((m) => [m.name, m]));
    const bodyModelNames = new Set<string>();
    for (const service of services) {
      for (const op of service.operations) {
        for (const name of bodyModelNamesOf(op, current)) bodyModelNames.add(name);
      }
    }
    if (bodyModelNames.size > 0) {
      const stripped = stripOmittedFields(
        models,
        bodyModelNames,
        omit,
        responseReachableNames(services, models),
        copyNames,
      );
      models = stripped.models;
      if (stripped.renames.size > 0) {
        services = services.map((s) => ({
          ...s,
          operations: s.operations.map((op) => renameBodyRefs(op, stripped.renames)),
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
 * to a union component. A union with no variant is a union too: a
 * component that is `oneOf: []`, for example. The result is `undefined` for
 * a body that is not a union: an object, an array, a primitive.
 */
function bodyUnionOf(ref: TypeRef | undefined, modelsByName: ReadonlyMap<string, Model>): BodyUnion | undefined {
  if (!ref) return undefined;
  const inner = unwrapNullable(ref);
  if (inner.kind === 'union') return { variants: inner.variants, inline: inner };
  if (inner.kind === 'model') {
    const model = modelsByName.get(inner.name);
    if (model?.variants) return { variants: model.variants, named: model };
  }
  return undefined;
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

/** Every model a kept operation's request bodies name: direct, through a union, or as a union component's variant. */
function bodyModelNamesOf(op: Operation, modelsByName: Map<string, Model>): string[] {
  const names: string[] = [];
  for (const ref of bodyTypeRefsOf(op)) {
    const inner = unwrapNullable(ref);
    if (inner.kind === 'union') {
      names.push(...modelNamesOf(inner.variants));
      continue;
    }
    if (inner.kind !== 'model') continue;
    names.push(inner.name);
    const model = modelsByName.get(inner.name);
    if (model?.variants) names.push(...modelNamesOf(model.variants));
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
 * The names of the request-only copies of one run. Pass 2 (`UnionNarrower`)
 * and pass 3 (`stripOmittedFields`) each ask it for the name of a copy, so
 * that the two kinds of copy of one component never get the same name:
 *
 * - The narrowed copy of a union component, with the marked variants only,
 *   is always `<Name>PublicClient`.
 * - The stripped copy of a model loses the omitted fields only, so a union
 *   component keeps every variant. It is `<Name>PublicClient` too. It is
 *   `<Name>PublicClientAllVariants` when a body of the surface sends the
 *   narrowed copy of the same component.
 *
 * Thus the second name is used only when the surface needs the two copies.
 * A body of the surface sends each narrowed copy: pass 2 makes a copy only
 * for a body entry that stays (`narrowBodies`). A media type that the run
 * drops gets no copy, so it does not change the name of a stripped copy.
 *
 * Each name comes from the name of the component and from the copies that
 * the surface needs of it. The order of the paths, the components and the
 * operations does not change a name. Pass 2 narrows every body before
 * pass 3 asks for a name.
 *
 * The run stops when a copy needs a name that a type of the document has:
 * a model or an enum (`documentTypeNames`). Each copy name of the two
 * passes goes through that one check (`refuseDocumentName`), and the
 * message names the kind of the type that has the name. A copy that this
 * run made is not a type of the document.
 *
 * Two models of the result never have the same name. The two suffixes end
 * differently, so only the two copies of one component can get one name,
 * and the stripped copy of a component that has a narrowed copy takes the
 * second name. A copy does not have the name of an enum of the result
 * either: the run leaves the enums of the document as they are.
 */
class CopyNames {
  /** The components of which this run made a narrowed copy. A body of the surface sends each of those copies. */
  private readonly narrowed = new Set<string>();

  /** `documentTypes` holds the type names of the input (`documentTypeNames`), before the run adds a copy. */
  constructor(private readonly documentTypes: ReadonlyMap<string, DocumentTypeKind>) {}

  /** The name of the copy of union component `name` that has the marked variants only. */
  narrowedCopyOf(name: string): string {
    const copy = `${name}${PUBLIC_CLIENT_COPY_SUFFIX}`;
    this.refuseDocumentName(
      copy,
      `${name} is sent with its public variants only by one operation and read with every variant by another reader,`,
    );
    this.narrowed.add(name);
    return copy;
  }

  /** The name of the copy of model `name` that loses the omitted fields only. */
  strippedCopyOf(name: string): string {
    const suffix = this.narrowed.has(name) ? PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX : PUBLIC_CLIENT_COPY_SUFFIX;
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
 * Narrows union components for the bodies kept through their variants. A
 * component in `readAsWritten` (`namesReadAsWritten`) has a reader that
 * takes no narrowing: a response, a parameter, or the body of an operation
 * marked as a whole. The narrower copies that component as
 * `<Name>PublicClient` (`CopyNames.narrowedCopyOf`) and narrows the copy,
 * so that reader keeps every variant. The narrower narrows every other
 * component in place: only narrowed bodies read it. Either way a component
 * is narrowed once and shared by every narrowed body that refers to it.
 *
 * The narrowed copy keeps the name `<Name>PublicClient` in every run. When
 * `omitFields` also needs a copy of the same component with every variant,
 * that copy takes the other name (`CopyNames.strippedCopyOf`).
 *
 * `narrowBodies` asks the narrower only for a body entry that stays on the
 * surface. Thus a component that only a dropped media type sends is not
 * narrowed and gets no copy.
 */
class UnionNarrower {
  private readonly inPlace = new Map<string, Model>();
  private readonly copies = new Map<string, Model>();

  constructor(
    readonly byName: Map<string, Model>,
    readonly publicModels: Set<string>,
    private readonly readAsWritten: Set<string>,
    private readonly copyNames: CopyNames,
  ) {}

  /** The name the request reference should carry once `name` is narrowed to its marked variants. */
  narrowComponent(name: string): string {
    const original = this.byName.get(name);
    if (!original) return name;
    if (this.readAsWritten.has(name)) {
      let copy = this.copies.get(name);
      if (!copy) {
        copy = { ...narrowNamedUnion(original, this.publicModels), name: this.copyNames.narrowedCopyOf(name) };
        this.copies.set(name, copy);
      }
      return copy.name;
    }
    if (!this.inPlace.has(name)) this.inPlace.set(name, narrowNamedUnion(original, this.publicModels));
    return name;
  }

  /**
   * Whether a request-body entry of an operation kept through its variants
   * stays on the surface. A union stays when at least one of its variants
   * carries the mark. A union left with no variant is dropped, and so is a
   * union that has none. An entry that is not a union has no variant to
   * mark, and stays as written.
   */
  keepsEntry(ref: TypeRef): boolean {
    const union = bodyUnionOf(ref, this.byName);
    return union === undefined || markedVariants(union.variants, this.publicModels).length > 0;
  }

  /** The model list with the in-place narrowings applied and each copy after its original. */
  apply(models: Model[]): Model[] {
    const out: Model[] = [];
    for (const model of models) {
      out.push(this.inPlace.get(model.name) ?? model);
      const copy = this.copies.get(model.name);
      if (copy) out.push(copy);
    }
    return out;
  }
}

/**
 * The operation with each media type of its request body narrowed to its
 * marked variants. One rule decides each entry (`UnionNarrower.keepsEntry`),
 * and the entry that `requestBody` was read from follows it as each other
 * entry does:
 *
 * - A union keeps the variants that carry the mark.
 * - A union left with no variant is dropped: the public client has no way
 *   to send it. The run does not narrow or copy its component, so the
 *   surface is the surface of the document without that media type.
 * - An entry that is not a union stays as written.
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
function narrowBodies(op: Operation, unions: UnionNarrower): Operation {
  const narrow = (ref: TypeRef): TypeRef | undefined => (unions.keepsEntry(ref) ? narrowEntry(ref, unions) : undefined);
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
 * One request-body entry that stays (`UnionNarrower.keepsEntry`), narrowed
 * through its `nullable` layers: a union, inline or a component, keeps
 * exactly the variants whose model carries the mark, so a bare string or
 * an unmarked object is dropped; a non-union entry is left as it was.
 */
function narrowEntry(ref: TypeRef, unions: UnionNarrower): TypeRef {
  if (ref.kind === 'nullable') return { ...ref, inner: narrowEntry(ref.inner, unions) };
  if (ref.kind === 'union') return narrowUnion(ref, markedVariants(ref.variants, unions.publicModels));
  if (ref.kind === 'model') {
    const model = unions.byName.get(ref.name);
    if (model?.variants && model.variants.length > 0) {
      const name = unions.narrowComponent(ref.name);
      return name === ref.name ? ref : { ...ref, name };
    }
  }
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

function narrowNamedUnion(model: Model, publicModels: Set<string>): Model {
  const variants = markedVariants(model.variants ?? [], publicModels);
  const next: Model = { ...model, variants };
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
 * operation after `narrowBodies`. The parser read the two properties from
 * the body of `written`. They must be those of the body of `op`: that body
 * can have fewer variants, and it can be the body of another media type.
 * The run asks only the body of `op` which members stay. So the groups
 * are the same for the document and for the same document with the
 * unmarked variants deleted by hand from the body.
 */
function narrowBodyReaders(
  written: Operation,
  op: Operation,
  documentModels: ModelLookup,
  narrowedModels: ModelLookup,
  changes: GroupChanges,
  omit: ReadonlySet<string>,
): Operation {
  const groups = narrowBodyGroups(
    op,
    {
      sends: (name) => bodyHasField(op.requestBody, name, narrowedModels),
      was: (name) => lastDeclaredField(name, typedVariantsOf(written.requestBody, documentModels), documentModels),
      now: (name) => lastDeclaredField(name, typedVariantsOf(op.requestBody, narrowedModels), narrowedModels),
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
 * that left. A body that is not a model or a union has no field, and an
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
  if (inner.kind !== 'model' || path.has(inner.name)) return false;
  const model = models.get(inner.name);
  if (!model) return false;
  if (!model.variants) return model.fields.some((f) => f.name === name);
  const next = new Set([...path, model.name]);
  return model.variants.some((v) => bodyHasField(v, name, models, next));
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
    if (inner.kind !== 'model' || path.has(inner.name)) continue;
    const model = models.get(inner.name);
    if (!model) continue;
    if (model.variants) {
      found = lastDeclaredField(name, model.variants, models, new Set([...path, model.name])) ?? found;
      continue;
    }
    const field = model.fields.find((f) => f.name === name);
    if (field) found = { owner: model.name, field };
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
 * parser read it from in the document, the member stays as written. When
 * it is another model, the member gets the type and the doc text of the
 * field of that model. When the parser reads the member from no branch of
 * the narrowed body, the member stays as written too.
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
        if (!to || body.was(member.name)?.owner === to.owner) return [member];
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
 * hold the fields of some variants only. A model on the path is not read
 * again.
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
  if (inner.kind !== 'model' || path.has(inner.name)) return new Set();
  const model = models.get(inner.name);
  if (!model) return new Set();
  if (model.variants) return inEach(model.variants, new Set([...path, model.name]));
  return new Set(model.fields.map((f) => f.name));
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
  renames: Map<string, string>,
): Record<string, OperationHint> {
  return Object.fromEntries(
    Object.entries(hints).map(([key, hint]) => [
      key,
      hint.split
        ? {
            ...hint,
            split: hint.split.map((s) => ({ ...s, targetVariant: renames.get(s.targetVariant) ?? s.targetVariant })),
          }
        : hint,
    ]),
  );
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
 * The models `roots` reach: the ones they name, and transitively the
 * fields, variants, bases and discriminator mappings of those. A model that
 * refers to itself, directly or through another, is visited once.
 */
function reachableModelNames(roots: readonly TypeRef[], models: Model[]): Set<string> {
  const byName = new Map(models.map((m) => [m.name, m]));
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (name: string): void => {
    if (reached.has(name)) return;
    reached.add(name);
    queue.push(name);
  };
  const visit = (ref: TypeRef): void => walkTypeRef(ref, { model: (r) => reach(r.name) });
  for (const ref of roots) visit(ref);
  while (queue.length > 0) {
    const model = byName.get(queue.pop()!);
    if (!model) continue;
    for (const ref of [...collectModelTypeRefs(model), ...(model.bases ?? [])]) visit(ref);
    for (const name of Object.values(model.discriminator?.mapping ?? {})) reach(name);
  }
  return reached;
}

/**
 * The models the kept operations reach through anything but a request body:
 * parameters, responses, errors, pagination, headers and callbacks, and
 * transitively the fields, variants, bases and discriminator mappings of
 * those. A request-body model in this set is shared with a response and
 * must not lose a field in place.
 */
function responseReachableNames(services: Service[], models: Model[]): Set<string> {
  return reachableModelNames(
    services.flatMap((service) => service.operations.flatMap(nonBodyTypeRefsOf)),
    models,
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
 * A body kept through its variants is not such a reader. When no reader
 * above reaches the component, the component is narrowed in place, and a
 * field of a kept variant that refers to the component again reads the
 * narrowed component too. When a reader above reaches it, that field keeps
 * its reference to the component as written: the variant model is shared
 * and is not copied.
 */
function namesReadAsWritten(kept: readonly KeptOperation[], models: Model[]): Set<string> {
  return reachableModelNames(
    kept.flatMap(({ op, variantNames }) =>
      variantNames === undefined ? [...nonBodyTypeRefsOf(op), ...bodyTypeRefsOf(op)] : nonBodyTypeRefsOf(op),
    ),
    models,
  );
}

// ---------------------------------------------------------------------------
// Omitted fields
// ---------------------------------------------------------------------------

/**
 * Remove the omitted fields from the request-body models and from the bases
 * they extend. A model that is also response surface is copied and the copy
 * is stripped instead; `renames` says which, and gives the name of the copy.
 *
 * The copy is named `<Name>PublicClient`. Pass 2 gives that name to the
 * narrowed copy of a union component. When a body sends that narrowed copy
 * and the component as written must be copied here too, the copy made here
 * is named `<Name>PublicClientAllVariants` (`CopyNames.strippedCopyOf`).
 * No response uses the narrowed copy, so it loses its fields in place and
 * keeps its name. The two copies refer to one stripped model for each
 * variant that they share.
 */
function stripOmittedFields(
  models: Model[],
  bodyNames: Set<string>,
  omit: Set<string>,
  responseReachable: Set<string>,
  copyNames: CopyNames,
): { models: Model[]; renames: Map<string, string> } {
  const byName = new Map(models.map((m) => [m.name, m]));

  // The chain: the body models, the variants of the union components among
  // them, and transitively the bases they extend.
  const chain = new Set<string>();
  const queue = [...bodyNames];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (chain.has(name)) continue;
    const model = byName.get(name);
    if (!model) continue;
    chain.add(name);
    queue.push(...modelNamesOf(model.bases ?? []), ...modelNamesOf(model.variants ?? []));
  }

  // A model changes when it declares an omitted field, or when a base or a
  // variant of its does (the reference must then follow the copy).
  const declares = (model: Model): boolean => model.fields.some((f) => omit.has(f.name));
  const needs = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of chain) {
      if (needs.has(name)) continue;
      const model = byName.get(name)!;
      const dependsOnChanged = [...modelNamesOf(model.bases ?? []), ...modelNamesOf(model.variants ?? [])].some((n) =>
        needs.has(n),
      );
      if (declares(model) || dependsOnChanged) {
        needs.add(name);
        changed = true;
      }
    }
  }

  const renames = new Map<string, string>();
  for (const name of needs) {
    if (responseReachable.has(name)) renames.set(name, copyNames.strippedCopyOf(name));
  }

  const rebuild = (model: Model): Model => ({
    ...model,
    name: renames.get(model.name) ?? model.name,
    fields: model.fields
      .filter((f) => !omit.has(f.name))
      .map((f) => (f.inheritedFrom ? { ...f, inheritedFrom: renameRef(f.inheritedFrom, renames) } : f)),
    ...(model.bases ? { bases: model.bases.map((b) => renameRef(b, renames)) } : {}),
    ...(model.variants ? { variants: model.variants.map((v) => renameRef(v, renames)) } : {}),
    ...(model.discriminator
      ? { discriminator: { ...model.discriminator, mapping: renameMapping(model.discriminator.mapping, renames) } }
      : {}),
  });

  // No model of `models` has the name of a copy made here: `CopyNames`
  // stops the run when a model of the document has it, and gives the
  // second name when pass 2 made a narrowed copy of the same component.
  const out: Model[] = [];
  for (const model of models) {
    if (!needs.has(model.name)) {
      out.push(model);
      continue;
    }
    // A shared model stays as it was for the responses; its copy follows it.
    if (renames.has(model.name)) out.push(model);
    out.push(rebuild(model));
  }
  return { models: out, renames };
}

/** `ref` with every model name `renames` maps pointed at its copy, through `nullable` and union wrappers. */
function renameRef(ref: TypeRef, renames: Map<string, string>): TypeRef {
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
    if (variants.every((v, i) => v === ref.variants[i]) && !ref.discriminator) return ref;
    const next: UnionType = { ...ref, variants };
    if (ref.discriminator?.mapping) {
      next.discriminator = { ...ref.discriminator, mapping: renameMapping(ref.discriminator.mapping, renames) };
    }
    return next;
  }
  return ref;
}

function renameMapping(mapping: Record<string, string>, renames: Map<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(mapping).map(([value, name]) => [value, renames.get(name) ?? name]));
}

/**
 * The operation with its request references pointed at the copies, in
 * every media type. The entry that `requestBody` was read from still shares
 * its TypeRef. An operation of which no media type is read as `requestBody`
 * carries its body in `requestBodyContents` only, and those entries follow
 * the copies too.
 */
function renameBodyRefs(op: Operation, renames: Map<string, string>): Operation {
  const body = op.requestBody && renameRef(op.requestBody, renames);
  const contents = op.requestBodyContents?.map((content) => {
    const type = body !== undefined && content.type === op.requestBody ? body : renameRef(content.type, renames);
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
