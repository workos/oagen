import { unescapePointerFragment } from '@redocly/openapi-core';

/**
 * A partial mapping replaces the default for every target it names.
 * An explicit key also wins over another component's default. Skip
 * ambiguous defaults so declaration order cannot choose a variant.
 */
export function completeMapping(mapping: Map<string, string>, defaults: [string, string][]): Map<string, string> {
  const mapped = new Set(mapping.values());
  const implicit = new Map<string, string | null>();
  for (const [value, name] of defaults) {
    if (mapped.has(name) || mapping.has(value)) continue;
    implicit.set(value, implicit.has(value) && implicit.get(value) !== name ? null : name);
  }
  for (const [value, name] of implicit) if (name !== null) mapping.set(value, name);
  return mapping;
}

export function componentKey(ref: unknown): string | undefined {
  const key = typeof ref === 'string' && /^#\/components\/schemas\/([^/]+)$/.exec(ref)?.[1];
  return key ? unescapePointerFragment(key) : undefined;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A mapping may name a component alias. Stop at the first key in the
 * union, even when that component itself references another variant.
 * Leave a missing or cyclic target unmatched.
 */
export function mappedBranch(
  schemas: Record<string, unknown>,
  target: string,
  keys: ReadonlySet<string | undefined>,
): string {
  const first = componentKey(target) ?? target;
  const seen = new Set<string>();
  let key: string | undefined = first;
  while (key !== undefined && !seen.has(key)) {
    if (keys.has(key)) return key;
    if (!Object.hasOwn(schemas, key)) break;
    seen.add(key);
    const alias: unknown = schemas[key];
    key = object(alias) ? componentKey(alias.$ref) : undefined;
  }
  return first;
}

/** Read the parent and its bases, staying out of variant schemas. */
function composition(schema: unknown, schemas: Record<string, unknown>, siblings: boolean, property: string) {
  let declaresProperty = false;
  let containsUnion = false;
  const members = new Set([schema]);
  for (const member of members) {
    if (!object(member)) continue;
    const base = componentKey(member.$ref);
    if (base && Object.hasOwn(schemas, base)) members.add(schemas[base]);
    if (member.$ref && !siblings) continue;
    if (member.oneOf || member.anyOf) containsUnion = true;
    if (object(member.properties) && Object.hasOwn(member.properties, property)) declaresProperty = true;
    if (Array.isArray(member.allOf)) for (const part of member.allOf) members.add(part);
  }
  return { declaresProperty, containsUnion };
}

interface ParentDispatch {
  key: string;
  property: string;
  mapping: Map<string, string>;
}

/**
 * Index named children by their declared allOf base. The names are raw
 * component keys on the wire, even when SDK models use transformed names.
 * Keep this dispatch separate from oneOf. It does not impose any child
 * assertions on instances of the parent.
 */
export function parentDispatches(schemas: Record<string, unknown>, siblings: boolean) {
  const parents = new Set<string>();
  const entries = Object.entries(schemas);
  for (const [key, schema] of entries) {
    if (object(schema) && !schema.oneOf && !schema.anyOf && (!schema.$ref || siblings) && object(schema.discriminator))
      parents.add(key);
  }
  const result = new Map<unknown, ParentDispatch>();
  if (!parents.size) return result;
  // A base may itself be a child. Resolve aliases to the nearest such
  // declaration, then walk the complete graph in a separate pass.
  const bases = new Set(parents);
  for (const [key, schema] of entries) {
    if (object(schema) && Array.isArray(schema.allOf) && (!schema.$ref || siblings)) bases.add(key);
  }
  const children = new Map<string, Set<string>>();
  for (const [key, schema] of entries) {
    if (!object(schema) || !Array.isArray(schema.allOf) || (schema.$ref && !siblings)) continue;
    const members = new Set(schema.allOf);
    for (const member of members) {
      if (!object(member)) continue;
      if (Array.isArray(member.allOf) && (!member.$ref || siblings)) {
        for (const nested of member.allOf) members.add(nested);
      }
      const base = componentKey(member.$ref);
      if (!base) continue;
      // As with a mapping target, a child can name its parent via an alias.
      const parent = mappedBranch(schemas, base, bases);
      if (parent === key || !bases.has(parent)) continue;
      const keys = children.get(parent) ?? new Set<string>();
      keys.add(key);
      children.set(parent, keys);
    }
  }

  for (const key of parents) {
    const schema = schemas[key];
    if (!object(schema) || !object(schema.discriminator)) continue;
    const { propertyName, mapping } = schema.discriminator;
    if (typeof propertyName !== 'string' || !propertyName) continue;
    // A fresh set per parent deduplicates diamonds and terminates cycles.
    // Pure aliases can be bases but do not introduce implicit tag values.
    const keys = new Set(children.get(key));
    for (const child of keys) {
      for (const descendant of children.get(child) ?? []) {
        if (descendant !== key) keys.add(descendant);
      }
    }
    const explicit = new Map<string, string>();
    if (object(mapping)) {
      for (const [value, target] of Object.entries(mapping)) {
        if (typeof target !== 'string') continue;
        const name = mappedBranch(schemas, target, keys);
        // Explicit tags can select a named schema outside the hierarchy.
        // Only descendants receive an implicit tag.
        if (Object.hasOwn(schemas, name) && object(schemas[name])) explicit.set(value, name);
      }
    }
    // Preserve an empty table before the first child appears, including
    // when a referenced base declares the discriminator property.
    const { declaresProperty, containsUnion } = composition(schema, schemas, siblings, propertyName);
    if (!keys.size && !explicit.size && !declaresProperty) continue;
    // A composed component can carry a mapping for a union in one of
    // its members. Do not reinterpret that union's targets as descendants.
    if (
      schema.allOf &&
      object(mapping) &&
      Object.keys(mapping).length &&
      ![...explicit.values()].some((name) => keys.has(name)) &&
      containsUnion
    )
      continue;
    result.set(schema, {
      key,
      property: propertyName,
      mapping: completeMapping(
        explicit,
        [...keys].map((name) => [name, name]),
      ),
    });
  }
  return result;
}
