/**
 * Documentation keywords that do not shape a model; ignored by
 * `schemaShape` at a schema's own level. `deprecated` is not one of them:
 * a deprecated copy never shares a live model's name, and a `const` member
 * deprecated on one side only makes a different enum, so `deprecated: true`
 * is shape at every level (a `false` is dropped, like `nullable: false`).
 */
const DOC_KEYWORDS = new Set(['description', 'title', 'example', 'examples', 'summary', 'externalDocs']);
export function isDocumentationKeyword(keyword: string): boolean {
  return DOC_KEYWORDS.has(keyword) || keyword.startsWith('x-');
}

/** Keywords whose value maps NAMES (not keywords) to schemas: names are kept verbatim, values recurse as schemas. */
export const NAMED_SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'definitions',
]);
/** Keywords whose value is a single schema. */
export const SCHEMA_KEYWORDS = new Set([
  'items',
  'additionalProperties',
  'additionalItems',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'unevaluatedProperties',
  'unevaluatedItems',
  'unevaluatedItems',
]);
/** Keywords whose value is an ordered list of schemas. */
export const SCHEMA_LIST_KEYWORDS = new Set(['allOf', 'oneOf', 'anyOf', 'prefixItems']);
/** Keywords whose list value is a set: compared order-insensitively. */
const UNORDERED_LIST_KEYWORDS = new Set(['required', 'type']);

/**
 * A canonical rendering of a schema's shape, for deciding whether two inline
 * schemas describe the same model: every structural keyword (`type`,
 * `properties`, `required`, `items`, `additionalProperties`,
 * `patternProperties`, `allOf`/`oneOf`/`anyOf`, `enum`, `const`, `format`,
 * `nullable`, ...) recursively, with keywords sorted and the `required` and
 * `type` lists order-insensitive. Documentation keywords (`description`,
 * `title`, `example`, `examples`, `summary`, `externalDocs`, `deprecated`)
 * and vendor extensions (`x-*`) are ignored, and so is `nullable: false`,
 * which the nullable unwrap leaves behind — but only where they are a
 * schema's own keywords. Inside `properties`, `patternProperties`,
 * `dependentSchemas`, `dependentRequired` and `$defs` the keys are property
 * names, kept verbatim: a field named `description` or `title` is part of the
 * shape. Enum, const and default values are compared as plain data, in
 * order, as the IR keeps them.
 */
export function schemaShape(schema: unknown): unknown {
  return shape(schema, false);
}

/** An annotation cannot affect how many oneOf alternatives match. */
export function assertionShape(schema: unknown): unknown {
  return shape(schema, true);
}

function shape(schema: unknown, assertionsOnly: boolean): unknown {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  // Plain data (enum members, const, default): sorted keys, nothing stripped.
  const dataKey = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(dataKey);
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) out[key] = dataKey(value[key]);
    return out;
  };
  const schemaKey = (value: unknown): unknown => {
    if (!isRecord(value)) return value; // boolean schemas such as `additionalProperties: true`
    const out: Record<string, unknown> = Object.create(null);
    for (const keyword of Object.keys(value).sort()) {
      const v = value[keyword];
      if (isDocumentationKeyword(keyword)) continue;
      if (assertionsOnly && (keyword === 'default' || keyword === 'deprecated')) continue;
      if (keyword === 'nullable' && v === false) continue;
      if (assertionsOnly && keyword === 'nullable' && (Array.isArray(value.oneOf) || Array.isArray(value.anyOf)))
        continue;
      if (keyword === 'deprecated' && v !== true) continue;
      if (NAMED_SCHEMA_MAPS.has(keyword) && isRecord(v)) {
        const named: Record<string, unknown> = Object.create(null);
        for (const name of Object.keys(v).sort()) named[name] = schemaKey(v[name]);
        out[keyword] = named;
      } else if (keyword === 'dependentRequired' && isRecord(v)) {
        const named: Record<string, unknown> = Object.create(null);
        for (const name of Object.keys(v).sort()) {
          const names = v[name];
          named[name] = Array.isArray(names) ? names.map(String).sort() : dataKey(names);
        }
        out[keyword] = named;
      } else if (SCHEMA_KEYWORDS.has(keyword)) {
        out[keyword] = schemaKey(v);
      } else if (SCHEMA_LIST_KEYWORDS.has(keyword) && Array.isArray(v)) {
        const members = v.map(schemaKey);
        if (assertionsOnly && (keyword === 'oneOf' || keyword === 'anyOf')) {
          if (value.nullable === true) members.push({ type: 'null' });
          members.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        }
        out[keyword] = members;
      } else if (UNORDERED_LIST_KEYWORDS.has(keyword) && Array.isArray(v)) {
        out[keyword] = v.map(String).sort();
      } else {
        out[keyword] = dataKey(v);
      }
    }
    return out;
  };
  return schemaKey(schema);
}
