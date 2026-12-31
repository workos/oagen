import { NAMED_SCHEMA_MAPS, SCHEMA_KEYWORDS } from '../utils/schema-shape.js';

// The documentation verdict (`wire.ts`) and the located entries
// (`wire-details.ts`) follow the keywords below. Keep one list for the two
// walks. An annotation below a keyword that only one walk follows gets no
// entry, or an entry with no exact pointer.
const annotations = new Set([
  'title',
  'description',
  'summary',
  'tags',
  'deprecated',
  'externalDocs',
  'example',
  'examples',
]);

/** Tell if a keyword holds text for a reader. Such a keyword and an
 * extension give no rule for the wire. */
export function isAnnotation(key: string) {
  return annotations.has(key) || key.startsWith('x-');
}

/** Keywords whose value maps names to declarations. A key of such a map
 * is a name, never a keyword: a header can have the name "description". */
export const DECLARATION_MAPS: ReadonlySet<string> = new Set([
  ...NAMED_SCHEMA_MAPS,
  'headers',
  'content',
  'encoding',
  'schemas',
  'responses',
  'parameters',
  'requestBodies',
  'securitySchemes',
  'flows',
  'scopes',
]);

/** Keywords whose value is one declaration. */
export const NESTED_DECLARATIONS: ReadonlySet<string> = new Set([
  ...SCHEMA_KEYWORDS,
  'schema',
  'requestBody',
  'components',
  'info',
]);

/** Tell if a key of a map names a declaration. The `flows` object can
 * have extensions beside its flows, and an extension is not a flow. */
export function namesDeclaration(map: string, key: string) {
  return map !== 'flows' || !key.startsWith('x-');
}

/** Tell if an absent entry of a map is the default entry. A form part
 * with no entry in `encoding` has the default encoding. A new entry is
 * thus an edit of the part, not an addition. */
export function hasDefaultEntries(map: string) {
  return map === 'encoding';
}
