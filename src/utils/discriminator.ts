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

interface ParentDispatch {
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
  const children = new Map<string, Set<string>>();
  for (const [key, schema] of Object.entries(schemas)) {
    if (!object(schema) || !Array.isArray(schema.allOf) || (schema.$ref && !siblings)) continue;
    for (const member of schema.allOf) {
      const parent = object(member) ? componentKey(member.$ref) : undefined;
      if (!parent || parent === key || !Object.hasOwn(schemas, parent)) continue;
      const keys = children.get(parent) ?? new Set<string>();
      keys.add(key);
      children.set(parent, keys);
    }
  }

  const result = new Map<unknown, ParentDispatch>();
  for (const [key, schema] of Object.entries(schemas)) {
    if (!object(schema) || schema.oneOf || schema.anyOf || !object(schema.discriminator)) continue;
    const { propertyName, mapping } = schema.discriminator;
    if (typeof propertyName !== 'string' || !propertyName) continue;
    const keys = children.get(key) ?? new Set<string>();
    if (!keys.size && (!object(schema.properties) || !Object.hasOwn(schema.properties, propertyName))) continue;
    const explicit = new Map<string, string>();
    if (object(mapping)) {
      for (const [value, target] of Object.entries(mapping)) {
        if (typeof target !== 'string') continue;
        const name = mappedBranch(schemas, target, keys);
        if (keys.has(name)) explicit.set(value, name);
      }
    }
    // A composed component can carry a mapping for a union in one of
    // its members. Do not reinterpret that union's targets as descendants.
    if (schema.allOf && !explicit.size && object(mapping) && Object.keys(mapping).length) continue;
    result.set(schema, {
      property: propertyName,
      mapping: completeMapping(
        explicit,
        [...keys].map((name) => [name, name]),
      ),
    });
  }
  return result;
}
