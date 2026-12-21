import type { RequestBodyContent, ResponseContent, TypeRef } from './types.js';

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
 * also resolves references in part header schemas. The encoding map stays
 * shared when doc URLs are expanded. */
export const formSchemas = new WeakMap<NonNullable<RequestBodyContent['encoding']>, DeclaredSchema>();

/** Locations use the parser's schema view. Its rewrites retain each
 * declared property's path and every written union index. */
export interface SchemaSources {
  doc: Record<string, unknown>;
  componentNames: ReadonlyMap<string, string>;
  arrayTypes: ReadonlyMap<string, TypeRef>;
  nullVariants: WeakSet<object>;
}
