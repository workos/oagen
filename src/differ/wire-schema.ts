import { isDeepStrictEqual as equal } from 'node:util';
import { unescapePointerFragment } from '@redocly/openapi-core';
import type { Constraints } from '../ir/types.js';
import { conjoinSchemaRules, constraintSchema, evaluatedProperties } from '../utils/schema-rules.js';
import { constraintsTightened, integerBounds } from './constraints.js';

// Keep additional rules separate from raw allOf members still awaiting resolution.
const repeated = Symbol('conjoined rules');
export type WireObject = Record<string, unknown>;

function extraRules(schema: WireObject & { [repeated]?: Constraints['allOf'] }) {
  return schema[repeated];
}

export function object(value: unknown): WireObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as WireObject) : {};
}

function pointer(doc: WireObject, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let target: unknown = doc;
  for (const token of ref.slice(2).split('/').map(unescapePointerFragment)) {
    if (!target || typeof target !== 'object' || !Object.hasOwn(target, token)) return undefined;
    target = (target as WireObject)[token];
  }
  return target;
}

/** Follow a chain in a bundled document. Read only own properties of the target. */
export function resolve(doc: WireObject, value: unknown, join = conjoin): unknown {
  const seen = new Set<unknown>();
  const siblings: WireObject[] = [];
  while (typeof object(value).$ref === 'string' && !seen.has(value)) {
    seen.add(value);
    const ref = object(value).$ref as string;
    const target = pointer(doc, ref);
    if (target === undefined) return value;
    if (String(doc.openapi).startsWith('3.1') && Object.keys(object(value)).length > 1) {
      const rest = { ...object(value) };
      delete rest.$ref;
      siblings.push(rest);
    }
    value = target;
  }
  if (value === false) return false;
  for (const sibling of siblings.reverse()) value = join(object(value), sibling);
  return value;
}

// Combine the declarations before testing their direction. Comparing each
// allOf member with a whole object would treat the fields from every other
// member as missing. Keep nested conjunctions lazy for recursive models.
function conjunction(a: unknown, b: unknown): unknown {
  return { allOf: [a, b] };
}

function conjoin(a: WireObject, b: WireObject, pair = conjunction): WireObject {
  const combined = { ...a, ...b };
  const allowedA = values(a, false);
  const allowedB = values(b, false);
  if (allowedA && allowedB) {
    delete combined.const;
    combined.enum = allowedA.filter((x) => allowedB.some((y) => equal(x, y)));
  }
  for (const key of ['items', 'additionalProperties']) {
    if (a[key] !== undefined && b[key] !== undefined) combined[key] = pair(a[key], b[key]);
  }
  if (a.properties && b.properties) {
    const fields = { ...object(a.properties), ...object(b.properties) };
    for (const [name, field] of Object.entries(object(a.properties))) {
      if (Object.hasOwn(object(b.properties), name)) fields[name] = pair(field, object(b.properties)[name]);
    }
    combined.properties = fields;
  }
  if (Array.isArray(a.required) && Array.isArray(b.required))
    combined.required = [...new Set([...a.required, ...b.required])];
  for (const key of ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties', 'minContains']) {
    const x = a[key],
      y = b[key];
    if (typeof x === 'number' && typeof y === 'number') combined[key] = Math.max(x, y);
  }
  for (const key of ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties', 'maxContains']) {
    const x = a[key],
      y = b[key];
    if (typeof x === 'number' && typeof y === 'number') combined[key] = Math.min(x, y);
  }
  if (a.type === 'integer' && b.type === 'number') combined.type = 'integer';
  if (a.additionalProperties === false || b.additionalProperties === false) combined.additionalProperties = false;
  if (a.uniqueItems === true) combined.uniqueItems = true;
  const extra = conjoinSchemaRules(
    { ...a, allOf: extraRules(a) },
    { ...b, allOf: extraRules(b) },
    combined as Constraints,
  );
  if (extra) Object.assign(combined, { [repeated]: extra });
  return combined;
}

/** Resolve each declaration once. A recursive allOf contributes its own
 * keywords once, with the other members still compared on this pass. */
function declarations(doc: WireObject) {
  // Intern lazy conjunctions for this traversal. Re-entering a recursive
  // property must bring us back to the pair already under comparison.
  const pairs = new Map<unknown, Map<unknown, unknown>>();
  function pair(a: unknown, b: unknown): unknown {
    if (a === b) return a;
    let row = pairs.get(a);
    if (!row) pairs.set(a, (row = new Map()));
    let entry = row.get(b);
    if (!entry) row.set(b, (entry = conjunction(a, b)));
    return entry;
  }
  const join = (a: WireObject, b: WireObject) => conjoin(a, b, pair);
  // Scope each rule before its declaring member is combined with another
  // schema. Keywords beside a 3.1 reference can see the target's fields.
  const prepared = new WeakSet<WireObject>();
  function scoped(schema: WireObject, target?: WireObject): WireObject {
    if (schema.unevaluatedProperties === undefined || prepared.has(schema)) return schema;
    const scope = target
      ? { ...schema, allOf: [target, ...(Array.isArray(schema.allOf) ? schema.allOf : [])] }
      : schema;
    return {
      ...schema,
      unevaluatedPropertiesScope: evaluatedProperties(
        scope,
        (ref) => pointer(doc, ref),
        String(doc.openapi).startsWith('3.1'),
      ),
    };
  }
  const seen = new Map<unknown, unknown>();
  function read(value: unknown): unknown {
    if (seen.has(value)) return seen.get(value);
    const raw = resolve(doc, value, (target, own) => {
      const merged = join(scoped(target), scoped(own, target));
      prepared.add(merged);
      return merged;
    });
    const resolved = object(raw).unevaluatedProperties !== undefined ? scoped(object(raw)) : raw;
    const schema = object(resolved);
    if (!Array.isArray(schema.allOf)) {
      seen.set(value, resolved);
      return resolved;
    }
    const { allOf, ...own } = schema;
    seen.set(value, own);
    let result: unknown = own;
    for (const member of allOf) {
      const part = read(member);
      if (part === false) {
        result = false;
        break;
      }
      result = join(object(result), object(part));
    }
    seen.set(value, result);
    return result;
  }
  return read;
}

function valueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return Number.isInteger(value) ? 'integer' : typeof value;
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
  if (schema.nullable === true && types.length) types.push('null');
  return parameter ? types.map((t) => (t === 'boolean' ? 'string' : t)) : types;
}

// The 3.0 nullable flag on a union has the same meaning as an explicit
// null alternative in 3.1. Normalize at each level, including nested unions.
function branches(schema: WireObject): unknown[] | undefined {
  const members = schema.oneOf ?? schema.anyOf;
  if (!Array.isArray(members)) return undefined;
  const rest = { ...schema };
  delete rest.oneOf;
  delete rest.anyOf;
  delete rest.nullable;
  // Each alternative must also satisfy the limits on the union itself.
  const variants = Object.keys(rest).length ? members.map((member) => ({ allOf: [rest, member] })) : members;
  return schema.nullable === true ? [...variants, { type: 'null' }] : variants;
}

function limits(schema: WireObject, doc: WireObject): Constraints | undefined {
  const result: Constraints = { ...schema, allOf: extraRules(schema) };
  const read = (value: unknown) =>
    constraintSchema(value, (ref) => pointer(doc, ref), String(doc.openapi).startsWith('3.1'));
  function bind(rules: Constraints) {
    for (const key of ['not', 'if', 'then', 'else', 'contains', 'propertyNames', 'unevaluatedProperties'] as const) {
      if (rules[key] !== undefined) rules[key] = read(rules[key]);
    }
    if (rules.dependentSchemas) {
      rules.dependentSchemas = Object.fromEntries(
        Object.entries(rules.dependentSchemas).map(([property, rule]) => [property, read(rule)!]),
      );
    }
    return rules;
  }
  bind(result);
  if (result.allOf) result.allOf = result.allOf.map((rule) => bind({ ...rule }));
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
  const fromSender = declarations(sender);
  const byReceiver = declarations(receiver);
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
  function visible(schema: WireObject, resolveField: (value: unknown) => unknown) {
    const flag = side === 'request' ? 'readOnly' : 'writeOnly';
    const hidden = new Set<string>();
    const properties = { ...object(schema.properties) };
    for (const [name, field] of Object.entries(properties)) {
      if (object(resolveField(field))[flag] === true) {
        delete properties[name];
        hidden.add(name);
      }
    }
    const required = Array.isArray(schema.required) ? schema.required.filter((key) => !hidden.has(key)) : [];
    return { properties, required, hidden };
  }
  function compare(a: WireObject, b: WireObject, url: boolean, namedEnum: boolean): boolean {
    // A reference the bundle could not resolve cannot safely stand for
    // the empty schema. Two references with the same spelling still pair.
    if (a.$ref !== b.$ref) return false;
    const branchesA = branches(a);
    const branchesB = branches(b);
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
      return openEnum || from.every((x) => to.some((y) => includes(x, y, url)));
    }
    const av = values(a, url);
    const bv = values(b, url);
    if (!namedEnum && bv && (!av || !av.every((v) => bv.some((w) => equal(v, w))))) return false;
    const at = av ? av.map(valueType) : types(a, url);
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
    if (constraintsTightened(limits(a, sender), limits(b, receiver))) return false;
    const { properties: ap, required: requiredA } = visible(a, fromSender);
    const { properties: bp, required: requiredB, hidden } = visible(b, byReceiver);
    if (requiredB.some((key) => !requiredA.includes(key))) return false;
    // A formerly writable field marked read-only can no longer be sent.
    if (side === 'request' && Object.keys(ap).some((key) => hidden.has(key))) return false;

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
