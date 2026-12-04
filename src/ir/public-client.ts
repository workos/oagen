import type { ApiSpec, Extensions, Model, Operation, Service, TypeRef, UnionType } from './types.js';
import { collectModelTypeRefs, collectOperationTypeRefs, walkTypeRef } from './types.js';
import type { OperationHint, SplitHint } from './operation-hints.js';

/**
 * The Operation Object and Schema Object extension that marks public-client
 * surface. `x-public-client: true` on an operation means a client that holds
 * no API key may call it. On a request-body `oneOf` variant it means the
 * operation may be called that way with that variant only; the operation's
 * other variants stay confidential. The parser keeps the key in the node's
 * `extensions`; nothing else in oagen reads it.
 */
export const PUBLIC_CLIENT_EXTENSION = 'x-public-client';

/**
 * The suffix of the request-only copy of a model: a request-body model that
 * loses an omitted field but is also part of a response keeps its fields
 * there, and the request references point at `<Name>PublicClient` instead.
 * A union component that loses its unmarked variants for one request body,
 * and that another reader reads as written, keeps its variants there the
 * same way.
 */
export const PUBLIC_CLIENT_COPY_SUFFIX = 'PublicClient';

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
   * also uses is copied first (see `PUBLIC_CLIENT_COPY_SUFFIX`), so the
   * response keeps its fields.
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
 * request body is a `oneOf` — written inline, or as a `$ref` to a union
 * component, under a `nullable` wrapper or not — and at least one variant
 * model carries it. In the second case the union keeps only those variants,
 * and a `split` hint keeps only the wrappers that target them. An operation
 * that carries the mark itself keeps its body as written, with every
 * variant, in every media type.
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
 * The result is stable: narrowing a narrowed surface again changes nothing.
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
  // the union its primary body is has a marked variant. The hint keeps the
  // wrappers that target a marked variant of ANY of its media types, since
  // each entry is narrowed by its own marks in pass 2.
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
        if (markedVariantsOf(op.requestBody).length === 0) continue;
        variantNames = new Set(bodyTypeRefsOf(op).flatMap(markedVariantsOf));
      }
      const hint = hints?.[key];
      if (nextHints && hint) nextHints[key] = narrowHint(hint, variantNames, omit);
      kept.push({ op, variantNames });
    }
    if (kept.length > 0) keptByService.push({ service, kept });
  }

  // Pass 2: narrow the unions, in every media type of every body kept
  // through its variants. The body of an operation marked as a whole is
  // not narrowed. A union component that a reader of the kept surface reads
  // as written (`namesReadAsWritten`) is copied and the copy narrowed: the
  // narrowed bodies refer to the copy, and that reader keeps every variant.
  // A component that only narrowed bodies read is narrowed in place.
  const readAsWritten = namesReadAsWritten(
    keptByService.flatMap(({ kept }) => kept),
    spec.models,
  );
  const unions = new UnionNarrower(modelsByName, publicModels, readAsWritten);
  let services: Service[] = keptByService.map(({ service, kept }) => ({
    ...service,
    operations: kept.map((k) => (k.variantNames ? narrowBodies(k.op, unions) : k.op)),
  }));
  let models = unions.apply(spec.models);

  // Pass 3: the fields a public client never sends.
  if (omit.size > 0) {
    const current = new Map(models.map((m) => [m.name, m]));
    const bodyModelNames = new Set<string>();
    for (const service of services) {
      for (const op of service.operations) {
        for (const name of bodyModelNamesOf(op, current)) bodyModelNames.add(name);
      }
    }
    if (bodyModelNames.size > 0) {
      const stripped = stripOmittedFields(models, bodyModelNames, omit, responseReachableNames(services, models));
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

/** The `oneOf` a request body is, through a `nullable` wrapper and a `$ref` to a union component. */
function bodyUnionOf(ref: TypeRef | undefined, modelsByName: Map<string, Model>): BodyUnion | undefined {
  if (!ref) return undefined;
  const inner = unwrapNullable(ref);
  if (inner.kind === 'union') return { variants: inner.variants, inline: inner };
  if (inner.kind === 'model') {
    const model = modelsByName.get(inner.name);
    if (model?.variants && model.variants.length > 0) return { variants: model.variants, named: model };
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

/**
 * Narrows union components for the bodies kept through their variants. A
 * component in `readAsWritten` (`namesReadAsWritten`) has a reader that
 * takes no narrowing: a response, a parameter, or the body of an operation
 * marked as a whole. The narrower copies that component as
 * `<Name>PublicClient` and narrows the copy, so that reader keeps every
 * variant. The narrower narrows every other component in place: only
 * narrowed bodies read it. Either way a component is narrowed once and
 * shared by every narrowed body that refers to it.
 */
class UnionNarrower {
  private readonly inPlace = new Map<string, Model>();
  private readonly copies = new Map<string, Model>();

  constructor(
    readonly byName: Map<string, Model>,
    readonly publicModels: Set<string>,
    private readonly readAsWritten: Set<string>,
  ) {}

  /** The name the request reference should carry once `name` is narrowed to its marked variants. */
  narrowComponent(name: string): string {
    const original = this.byName.get(name);
    if (!original) return name;
    if (this.readAsWritten.has(name)) {
      const copyName = `${name}${PUBLIC_CLIENT_COPY_SUFFIX}`;
      if (!this.copies.has(name)) {
        if (this.byName.has(copyName)) {
          throw new Error(
            `public-client: ${name} is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as ${copyName}, but a model of that name already exists`,
          );
        }
        this.copies.set(name, { ...narrowNamedUnion(original, this.publicModels), name: copyName });
      }
      return copyName;
    }
    if (!this.inPlace.has(name)) this.inPlace.set(name, narrowNamedUnion(original, this.publicModels));
    return name;
  }

  /** How many variants a narrowed entry keeps: a component's, an inline union's, or one for anything else. */
  variantCount(ref: TypeRef): number {
    const inner = unwrapNullable(ref);
    if (inner.kind === 'union') return inner.variants.length;
    if (inner.kind === 'model') {
      const narrowed =
        [...this.copies.values()].find((m) => m.name === inner.name) ??
        this.inPlace.get(inner.name) ??
        this.byName.get(inner.name);
      if (narrowed?.variants) return narrowed.variants.length;
    }
    return 1;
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
 * The operation with every request-body entry narrowed to its marked
 * variants, the primary entry still shared by identity. An alternate entry
 * left with no variant is dropped: the public client has no way to send it.
 * `requestBodyContentTypes` lists one media type per `requestBodyContents`
 * entry in the same order, so the two are filtered together; the primary
 * entry is never dropped, so `requestBodyContentType` still names it.
 */
function narrowBodies(op: Operation, unions: UnionNarrower): Operation {
  if (!op.requestBody) return op;
  const primary = narrowEntry(op.requestBody, unions);
  const next: Operation = { ...op, requestBody: primary };
  // The media-type entries may carry the same union. The one `requestBody`
  // was read from must keep sharing its TypeRef, since the walkers tell it
  // apart from an alternate content by identity; an alternate is narrowed
  // by its own marks, whether it is written inline or refers to a component.
  if (op.requestBodyContents) {
    const narrowed = op.requestBodyContents.map((content) =>
      content.type === op.requestBody
        ? { ...content, type: primary }
        : { ...content, type: narrowEntry(content.type, unions) },
    );
    const keptIndexes = narrowed.flatMap((content, i) =>
      content.type === primary || unions.variantCount(content.type) > 0 ? [i] : [],
    );
    next.requestBodyContents = keptIndexes.map((i) => narrowed[i]);
    if (op.requestBodyContentTypes) {
      const types = op.requestBodyContentTypes;
      next.requestBodyContentTypes = keptIndexes.map((i) => types[i]);
    }
  }
  return next;
}

/**
 * One request-body entry narrowed through its `nullable` layers: a union,
 * inline or a component, keeps exactly the variants whose model carries
 * the mark, so a bare string or an unmarked object is dropped; a non-union
 * entry is left as it was.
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
 * they extend. A model that is also response surface is copied under
 * `<Name>PublicClient` and the copy is stripped instead; `renames` says which.
 */
function stripOmittedFields(
  models: Model[],
  bodyNames: Set<string>,
  omit: Set<string>,
  responseReachable: Set<string>,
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
    if (!responseReachable.has(name)) continue;
    const copy = `${name}${PUBLIC_CLIENT_COPY_SUFFIX}`;
    if (byName.has(copy)) {
      throw new Error(
        `public-client: ${name} is both request and response surface and would be copied as ${copy}, but a model of that name already exists`,
      );
    }
    renames.set(name, copy);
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

/** The operation with its request references pointed at the copies, the primary media-type entry still shared by identity. */
function renameBodyRefs(op: Operation, renames: Map<string, string>): Operation {
  if (!op.requestBody) return op;
  const body = renameRef(op.requestBody, renames);
  const contents = op.requestBodyContents?.map((content) =>
    content.type === op.requestBody
      ? { ...content, type: body }
      : { ...content, type: renameRef(content.type, renames) },
  );
  const unchanged =
    body === op.requestBody &&
    (contents === undefined || contents.every((c, i) => c.type === op.requestBodyContents![i].type));
  if (unchanged) return op;
  const next: Operation = { ...op, requestBody: body };
  if (contents) next.requestBodyContents = contents;
  return next;
}
