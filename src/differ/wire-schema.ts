import { isDeepStrictEqual as equal } from 'node:util';
import { unescapePointerFragment } from '@redocly/openapi-core';
import type { Constraints } from '../ir/types.js';
import { constraintsTightened, integerBounds } from './constraints.js';

export type WireObject = Record<string, unknown>;

export function object(value: unknown): WireObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as WireObject) : {};
}

/** Follow a chain in a bundled document. Read only own properties of the target. */
export function resolve(doc: WireObject, value: unknown): unknown {
  const seen = new Set<unknown>();
  const siblings: WireObject[] = [];
  while (typeof object(value).$ref === 'string' && !seen.has(value)) {
    seen.add(value);
    const ref = object(value).$ref as string;
    if (!ref.startsWith('#/')) break;
    let target: unknown = doc;
    for (const token of ref.slice(2).split('/').map(unescapePointerFragment)) {
      if (!target || typeof target !== 'object' || !Object.hasOwn(target, token)) return value;
      target = (target as WireObject)[token];
    }
    if (String(doc.openapi).startsWith('3.1') && Object.keys(object(value)).length > 1) {
      const rest = { ...object(value) };
      delete rest.$ref;
      siblings.push(rest);
    }
    value = target;
  }
  if (value === false) return false;
  for (const sibling of siblings.reverse()) {
    const target = object(value);
    // Properties and required names declared beside a schema reference in
    // 3.1 augment the referenced object.
    value = {
      ...target,
      ...sibling,
      ...(target.properties && sibling.properties
        ? { properties: { ...object(target.properties), ...object(sibling.properties) } }
        : {}),
      ...(Array.isArray(target.required) && Array.isArray(sibling.required)
        ? { required: [...target.required, ...sibling.required] }
        : {}),
    };
  }
  return value;
}

function values(schema: WireObject, parameter: boolean): unknown[] | undefined {
  const allowed = Object.hasOwn(schema, 'const')
    ? [schema.const]
    : Array.isArray(schema.enum)
      ? schema.enum
      : undefined;
  if (!parameter) return allowed;
  // A boolean and the strings "true" and "false" have the same URL spelling.
  return allowed?.map(String) ?? (schema.type === 'boolean' ? ['true', 'false'] : undefined);
}

function types(schema: WireObject, parameter: boolean): unknown[] {
  const types = Array.isArray(schema.type) ? [...schema.type] : schema.type ? [schema.type] : [];
  if (schema.nullable === true) types.push('null');
  return parameter ? types.map((t) => (t === 'boolean' ? 'string' : t)) : types;
}

function limits(schema: WireObject): Constraints | undefined {
  const result = { ...schema } as Constraints;
  // In 3.0 an exclusive bound is a flag on its inclusive counterpart.
  if (typeof schema.exclusiveMinimum === 'boolean') {
    result.exclusiveMinimum = schema.exclusiveMinimum ? result.minimum : undefined;
  }
  if (typeof schema.exclusiveMaximum === 'boolean') {
    result.exclusiveMaximum = schema.exclusiveMaximum ? result.maximum : undefined;
  }
  return schema.type === 'integer' ? integerBounds(result, { kind: 'primitive', type: 'integer' }) : result;
}

type SchemaSide = 'request' | 'response' | 'string-response';

/**
 * Check the declared values a sender can produce against what a reader
 * accepts. For a compatible change, the reverse check distinguishes the
 * same shape from an additive change. It also counts optional fields and
 * defaults that differ without affecting which values are accepted.
 */
function accepted(
  sender: WireObject,
  sent: unknown,
  receiver: WireObject,
  read: unknown,
  side: SchemaSide,
  parameter: boolean,
  checkReverse: boolean,
): boolean {
  const active = new Map<unknown, Set<unknown>>();
  // A component may reference the same child through several fields at
  // every level. Cache completed comparisons so a DAG stays linear. A
  // recursive result that depends on an in-progress pair is provisional.
  const completed = new Map<unknown, Map<unknown, boolean>>();
  let cycles = 0;
  const resolved = (doc: WireObject) => {
    const seen = new Map<unknown, unknown>();
    return (value: unknown) => {
      if (!seen.has(value)) seen.set(value, resolve(doc, value));
      return seen.get(value);
    };
  };
  const fromSender = resolved(sender);
  const byReceiver = resolved(receiver);
  function includes(left: unknown, right: unknown, url = false): boolean {
    const cached = !url ? completed.get(left)?.get(right) : undefined;
    if (cached !== undefined) return cached;
    const a = fromSender(left);
    const b = byReceiver(right);
    if (b === true || b === undefined || a === false) return true;
    if (b === false) return false;
    const seen = active.get(a) ?? new Set();
    if (seen.has(b)) {
      cycles++;
      return true;
    }
    const previousCycles = cycles;
    seen.add(b);
    active.set(a, seen);
    try {
      // A component enum the SDK never decodes is compared by diffEnums.
      // Its values changing under the same name does not also make the
      // string a closed SDK enum (#762). Inline enums have no such report.
      const ref = object(left).$ref;
      const namedEnum =
        side === 'string-response' &&
        typeof ref === 'string' &&
        /^#\/components\/schemas\/[^/]+$/.test(ref) &&
        ref === object(right).$ref &&
        object(left).enum === undefined &&
        object(right).enum === undefined &&
        Array.isArray(object(a).enum) &&
        Array.isArray(object(b).enum);
      const result = compare(object(a), object(b), url, namedEnum);
      if (!url && previousCycles === cycles) {
        const row = completed.get(left) ?? new Map();
        row.set(right, result);
        completed.set(left, row);
      }
      return result;
    } finally {
      seen.delete(b);
      if (!seen.size) active.delete(a);
    }
  }
  function compare(a: WireObject, b: WireObject, url: boolean, namedEnum: boolean): boolean {
    // A reference the bundle could not resolve cannot safely stand for
    // the empty schema. Two references with the same spelling still pair.
    if (a.$ref !== b.$ref) return false;
    const branchesA = a.oneOf ?? a.anyOf;
    const branchesB = b.oneOf ?? b.anyOf;
    if (Array.isArray(branchesA) || Array.isArray(branchesB)) {
      if (Array.isArray(branchesA) && Array.isArray(branchesB) && !!a.oneOf !== !!b.oneOf) return false;
      const from = Array.isArray(branchesA) ? branchesA : [a];
      const to = Array.isArray(branchesB) ? branchesB : [b];
      // Keep a closed enum written beside its own primitive in anyOf as the
      // same documented values. An enum member added explicitly still counts.
      const openEnum =
        from.length === 2 &&
        Array.isArray(a.anyOf) &&
        Array.isArray(b.enum) &&
        from.some((x) => equal(fromSender(x), b)) &&
        from.some((x) => equal(fromSender(x), { type: b.type }));
      if (!openEnum && !from.every((x) => to.some((y) => includes(x, y, url)))) return false;
      if (!Array.isArray(branchesA) || !Array.isArray(branchesB)) return true;
    }
    if (Array.isArray(a.allOf) || Array.isArray(b.allOf)) {
      const from = Array.isArray(a.allOf) ? a.allOf : [];
      const to = Array.isArray(b.allOf) ? b.allOf : [];
      if (!to.every((y) => from.some((x) => includes(x, y, url)))) return false;
    }
    const av = values(a, url);
    const bv = values(b, url);
    if (!namedEnum && bv && (!av || !av.every((v) => bv.some((w) => equal(v, w))))) return false;
    const at = types(a, url);
    const bt = types(b, url);
    if (
      bt.length &&
      ((!at.length && !av) || at.some((t) => !bt.includes(t) && !(t === 'integer' && bt.includes('number'))))
    )
      return false;
    // A request can rely on an omitted field's default. A default on a
    // response only documents the value, so it counts on the reverse
    // check for any change, never as a break.
    if ((side === 'request' || checkReverse) && !equal(a.default, b.default)) return false;
    if (b.format && a.format !== b.format) return false;
    if (constraintsTightened(limits(a), limits(b))) return false;
    const requiredA = Array.isArray(a.required) ? a.required : [];
    if (Array.isArray(b.required) && b.required.some((k) => !requiredA.includes(k))) return false;

    const ap = object(a.properties);
    const bp = object(b.properties);
    // Losing even an optional field takes away a value clients could
    // read. A writer may still send a field the receiver stops reading,
    // subject to additionalProperties below.
    if (side !== 'request' && Object.keys(bp).some((key) => !Object.hasOwn(ap, key))) return false;
    if (
      checkReverse &&
      (Object.keys(ap).length !== Object.keys(bp).length || Object.keys(ap).some((key) => !Object.hasOwn(bp, key)))
    )
      return false;
    for (const key of Object.keys(ap)) {
      const schema = Object.hasOwn(bp, key) ? bp[key] : b.additionalProperties;
      if (!includes(ap[key], schema)) return false;
    }
    if (!includes(a.additionalProperties, b.additionalProperties)) return false;
    const aPatterns = object(a.patternProperties);
    for (const [key, schema] of Object.entries(object(b.patternProperties))) {
      if (!Object.hasOwn(aPatterns, key) || !includes(aPatterns[key], schema)) return false;
    }
    const tupleA = Array.isArray(a.prefixItems) ? a.prefixItems : [];
    const tupleB = Array.isArray(b.prefixItems) ? b.prefixItems : [];
    for (let i = 0; i < Math.max(tupleA.length, tupleB.length); i++) {
      if (!includes(tupleA[i] ?? a.items, tupleB[i] ?? b.items)) return false;
    }
    return includes(a.items, b.items);
  }
  return includes(sent, read, parameter);
}

/**
 * Compare two declared body schemas by direction. The new service receives
 * requests and sends responses. A string response uses the same rules as a
 * response, with edits to a named enum's members left to the enum diff.
 */
export function schemaVerdict(
  oldDoc: WireObject,
  before: unknown,
  newDoc: WireObject,
  after: unknown,
  side: SchemaSide,
  parameter = false,
): 'breaking' | 'additive' | undefined {
  const [sender, sent, receiver, read] =
    side === 'request' ? [oldDoc, before, newDoc, after] : [newDoc, after, oldDoc, before];
  if (!accepted(sender, sent, receiver, read, side, parameter, false)) return 'breaking';
  return accepted(receiver, read, sender, sent, side, parameter, true) ? undefined : 'additive';
}
