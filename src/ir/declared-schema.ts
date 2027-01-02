import type { Constraints, Model, RequestBodyContent, ResponseContent, TypeRef, WebhookResponse } from './types.js';

/** A schema as written and the document context needed to follow its references. */
export interface DeclaredSchema {
  schema: unknown;
  document: Record<string, unknown>;
}

/**
 * Declaration of a response that the SDK reads as a string (#950). Keeping
 * the declaration on the parsed entry by identity leaves the SDK's types,
 * generated models and serialized IR untouched. As with the primary entry's
 * shared TypeRef, this information is available on the parser's own output.
 */
export const responseSchemas = new WeakMap<ResponseContent, DeclaredSchema>();

/** The form schema supplies each part's default content type. Its document
 * also resolves references in part header schemas. A body can declare
 * these defaults without any explicit encoding map. */
export const formSchemas = new WeakMap<RequestBodyContent, DeclaredSchema>();

export function copyFormSchema(entry: RequestBodyContent, copy: RequestBodyContent): RequestBodyContent {
  const declaration = formSchemas.get(entry);
  if (declaration) formSchemas.set(copy, declaration);
  return copy;
}

/** Locations use the parser's schema view. Its rewrites retain each
 * declared property's path and every written union index. */
export interface SchemaSources {
  doc: Record<string, unknown>;
  componentNames: ReadonlyMap<string, string>;
  arrayTypes: ReadonlyMap<string, TypeRef>;
  nullVariants: WeakSet<object>;
}

/**
 * The component keys and pins that select union variants on the wire (#949).
 * Generated names need not match the original keys. Keep this information
 * with the parser's mapping, including an empty one, so emitters still
 * see exactly the mapping the parser could resolve for them.
 */
export const discriminatorComponents = new WeakMap<
  Record<string, string>,
  {
    /** Read the final names after the parser has settled references and renamed inline models. */
    variants: readonly TypeRef[];
    /** Each variant's pin, else its component key if it has one. */
    defaults: (string | undefined)[];
    /** Inline mappings spell targets as written, even under schemaNameTransform. */
    targets: Map<string, string>;
  }
>();

/**
 * The reply sent by a webhook or callback receiver. Like an opaque
 * operation response, this declaration is available to the differ without
 * minting SDK models for data the SDK never decodes.
 */
export const receiverReplies = new WeakMap<
  WebhookResponse,
  { content?: Record<string, unknown>; headers?: unknown; document: Record<string, unknown> }
>();

/** The SDK represents only typed catch-alls. Remember local prohibitions
 * for comparing them to unevaluatedProperties without adding synthetic
 * validation keywords to the SDK model or to generated code. */
export const closedObjectLimits = new WeakMap<object, Constraints>();

export function copyObjectLimits<T extends object>(source: object, target: T): T {
  const limits = closedObjectLimits.get(source);
  if (limits) closedObjectLimits.set(target, limits);
  return target;
}

/**
 * The constraints whose `maxItems` has no effect in the document: the
 * limit stands beside a `$ref` in an OAS 3.0 document, which gives such a
 * keyword no effect. The parser keeps the limit in `constraints`. The SDK
 * diff does not read it as a limit that keeps the arrays short, so an
 * `unevaluatedItems` rule still counts against it (workos/oagen#1067).
 * The record is by identity, so it lives in the process: an IR that was
 * written to a file and read again has no record.
 */
export const idleLengthLimits = new WeakSet<Constraints>();

/** A direct alias reaches its parent's dispatch table. Unlike an allOf
 * child it can carry any of the parent tags in an operation body. */
export const dispatchAliases = new WeakMap<Model, string>();

/** Retain parser-only metadata when making a documentation copy. */
export function copyModelSchema(model: Model, copy: Model): Model {
  const parent = dispatchAliases.get(model);
  if (parent !== undefined) dispatchAliases.set(copy, parent);
  return copyObjectLimits(model, copy);
}
