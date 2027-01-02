import { NAMED_SCHEMA_MAPS, SCHEMA_KEYWORDS, SCHEMA_LIST_KEYWORDS } from '../utils/schema-shape.js';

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
  'variables',
]);

/** Keywords whose value is a list of declarations. The members of a schema
 * list pair by position. The walks follow no other array. The value of
 * `security` holds scheme names, and the value of `enum`, `const` or
 * `default` is data. A key in such a value is never an annotation.
 * `parameters` is a list at an operation and a map below `components`. It
 * is in `DECLARATION_MAPS`: its members pair by position, as keys do. */
export const DECLARATION_LISTS: ReadonlySet<string> = new Set([...SCHEMA_LIST_KEYWORDS, 'servers']);

/** Keywords whose value is one declaration. */
export const NESTED_DECLARATIONS: ReadonlySet<string> = new Set([
  ...SCHEMA_KEYWORDS,
  'schema',
  'requestBody',
  'components',
  'info',
]);

/** Tell if a key of a map names a declaration. The `flows` object can
 * have extensions beside its flows, and an extension is not a flow. A key
 * that names no declaration is an annotation of the map object: the walks
 * compare its value, and its entry has the key as its keyword. */
export function namesDeclaration(map: string, key: string) {
  return map !== 'flows' || !key.startsWith('x-');
}

/** Tell if the value of an entry of a map is the text of that entry, not a
 * declaration. The `scopes` map of an OAuth flow gives each scope name its
 * description. The name is data. The value is the text: another value for
 * a name that the two documents have is a documentation edit. Two values
 * that are objects stay declarations, as for each other map. */
export function isTextEntry(map: string, before: unknown, after: unknown) {
  const declaration = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
  return map === 'scopes' && !(declaration(before) && declaration(after));
}

/** Tell if the members of a list pair by their `url`. A server keeps its
 * identity when its list has a new order, and a server with a new `url` is
 * another server. `pairedServers` gives the pairs, as the compatibility
 * check makes them. */
export function pairsByUrl(list: string) {
  return list === 'servers';
}

/** Tell if an absent entry of a map is the default entry. A form part
 * with no entry in `encoding` has the default encoding. A new entry is
 * thus an edit of the part, not an addition. */
export function hasDefaultEntries(map: string) {
  return map === 'encoding';
}
