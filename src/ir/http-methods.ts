import type { HttpMethod } from './types.js';

/**
 * HTTP methods whose request body is the primary parameter carrier. On such
 * a method, a query parameter that the request body also declares goes in
 * the body only (`Operation.bodyOwnedQueryParams`). The parser asks this set
 * when it reads an operation, and the public-client surface asks it when a
 * narrowed body owns another set of parameters (`toPublicClientSurface`).
 */
export const BODY_CARRYING_METHODS: ReadonlySet<HttpMethod> = new Set<HttpMethod>(['post', 'put', 'patch']);
