import type {
  ApiSpec,
  Extensions,
  Model,
  Operation,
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
   * models of every kept operation, from the bases those models extend, and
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
 * document.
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
  let services: Service[] = keptByService.map(({ service, kept }) => ({
    ...service,
    operations: kept.map((k) => (k.variantNames ? narrowBodies(k.op, unions) : k.op)),
  }));
  let models = unions.apply(spec.models);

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
function bodyUnionOf(ref: TypeRef | undefined, modelsByName: Map<string, Model>): BodyUnion | undefined {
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
