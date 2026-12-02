import type { ApiSpec, Extensions, Model, Operation, Service, TypeRef, UnionType } from './types.js';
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

/** Whether an IR node carries `x-public-client: true`. */
export function isPublicClient(node: { extensions?: Extensions } | undefined): boolean {
  return node?.extensions?.[PUBLIC_CLIENT_EXTENSION] === true;
}

export interface PublicClientOptions {
  /**
   * Wire names of request-body fields a public client must never send
   * (`client_secret`, for example). They are removed from the request-body
   * models of every kept operation and from the `inferFromClient`,
   * `exposedParams` and `optionalParams` of its hints, so no emitter writes a
   * method that reads them from the client configuration or sends them.
   */
  omitFields?: string[];
}

export interface PublicClientSurface {
  /** The spec narrowed to the public-client operations, their services and bodies. Webhooks are dropped. */
  spec: ApiSpec;
  /** The hints, with split wrappers and client-inferred fields narrowed to match. */
  operationHints?: Record<string, OperationHint>;
}

/**
 * Narrow a spec and its operation hints to the public-client surface.
 *
 * An operation is kept when it carries `x-public-client: true`, or when its
 * request body is a `oneOf` union and at least one variant model carries it;
 * in the second case the union keeps only those variants, and a `split` hint
 * keeps only the wrappers that target them. A service with no kept operation
 * is dropped, as are the document's webhooks: a public client receives none.
 * The models and enums are left in place; the engine prunes them to the ones
 * the kept operations reach, as it does in every run.
 *
 * `omitFields` names the request-body fields a public client never sends.
 */
export function toPublicClientSurface(
  spec: ApiSpec,
  hints: Record<string, OperationHint> | undefined,
  options: PublicClientOptions = {},
): PublicClientSurface {
  const omit = new Set(options.omitFields ?? []);
  const publicModels = new Set(spec.models.filter((m) => isPublicClient(m)).map((m) => m.name));
  const nextHints: Record<string, OperationHint> | undefined = hints ? { ...hints } : undefined;
  const bodyModelNames = new Set<string>();
  const services: Service[] = [];

  for (const service of spec.services) {
    const operations: Operation[] = [];
    for (const op of service.operations) {
      const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
      let kept: Operation | undefined;
      let keptVariantNames: Set<string> | undefined;
      if (isPublicClient(op)) {
        kept = op;
      } else if (op.requestBody?.kind === 'union') {
        const publicVariants = op.requestBody.variants.filter((v) => {
          const name = variantModelName(v);
          return name !== undefined && publicModels.has(name);
        });
        if (publicVariants.length > 0) {
          keptVariantNames = new Set(publicVariants.map(variantModelName).filter((n): n is string => n !== undefined));
          const names = keptVariantNames;
          const narrowed = narrowUnion(op.requestBody, publicVariants, names);
          kept = { ...op, requestBody: narrowed };
          // The media-type entries carry the same union. The one `requestBody`
          // was read from must keep sharing its TypeRef, since the walkers tell
          // it apart from an alternate content by identity; an alternate is
          // narrowed by value.
          if (op.requestBodyContents) {
            kept.requestBodyContents = op.requestBodyContents.map((content) =>
              content.type === op.requestBody
                ? { ...content, type: narrowed }
                : { ...content, type: narrowRef(content.type, names) },
            );
          }
        }
      }
      if (!kept) continue;
      if (kept.requestBody) {
        for (const name of bodyModelNamesOf(kept.requestBody)) bodyModelNames.add(name);
      }
      const hint = hints?.[key];
      if (nextHints && hint) nextHints[key] = narrowHint(hint, keptVariantNames, omit);
      operations.push(kept);
    }
    if (operations.length > 0) services.push({ ...service, operations });
  }

  const models =
    omit.size === 0 ? spec.models : spec.models.map((m) => (bodyModelNames.has(m.name) ? stripFields(m, omit) : m));
  const { webhooks: _webhooks, ...rest } = spec;
  return { spec: { ...rest, services, models }, operationHints: nextHints };
}

function variantModelName(ref: TypeRef): string | undefined {
  if (ref.kind === 'model') return ref.name;
  if (ref.kind === 'nullable' && ref.inner.kind === 'model') return ref.inner.name;
  return undefined;
}

function bodyModelNamesOf(ref: TypeRef): string[] {
  if (ref.kind === 'union') return ref.variants.map(variantModelName).filter((n): n is string => n !== undefined);
  const name = variantModelName(ref);
  return name === undefined ? [] : [name];
}

/** A union narrowed to the kept model variants; any other TypeRef as it was. */
function narrowRef(ref: TypeRef, keptNames: Set<string>): TypeRef {
  if (ref.kind !== 'union') return ref;
  const variants = ref.variants.filter((v) => {
    const name = variantModelName(v);
    return name === undefined || keptNames.has(name);
  });
  return narrowUnion(ref, variants, keptNames);
}

function narrowUnion(union: UnionType, variants: TypeRef[], keptNames: Set<string>): UnionType {
  const next: UnionType = { ...union, variants };
  const disc = union.discriminator;
  if (disc?.mapping) {
    const mapping = Object.fromEntries(Object.entries(disc.mapping).filter(([, name]) => keptNames.has(name)));
    next.discriminator = { ...disc, mapping };
  }
  return next;
}

function narrowHint(hint: OperationHint, keptVariantNames: Set<string> | undefined, omit: Set<string>): OperationHint {
  const next: OperationHint = { ...hint };
  if (hint.split) {
    next.split = hint.split
      .filter((s) => keptVariantNames === undefined || keptVariantNames.has(s.targetVariant))
      .map((s) => narrowSplit(s, omit));
  }
  if (hint.inferFromClient) next.inferFromClient = hint.inferFromClient.filter((f) => !omit.has(f));
  return next;
}

function narrowSplit(split: SplitHint, omit: Set<string>): SplitHint {
  const next: SplitHint = { ...split };
  if (split.inferFromClient) next.inferFromClient = split.inferFromClient.filter((f) => !omit.has(f));
  if (split.exposedParams) next.exposedParams = split.exposedParams.filter((f) => !omit.has(f));
  if (split.optionalParams) next.optionalParams = split.optionalParams.filter((f) => !omit.has(f));
  return next;
}

function stripFields(model: Model, omit: Set<string>): Model {
  if (!model.fields.some((f) => omit.has(f.name))) return model;
  return { ...model, fields: model.fields.filter((f) => !omit.has(f.name)) };
}
