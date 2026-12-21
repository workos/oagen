import type { ResponseContent } from './types.js';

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
