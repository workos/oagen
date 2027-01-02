import { isDeepStrictEqual as equal } from 'node:util';
import { unescapePointerFragment } from '@redocly/openapi-core';
import type { Constraints } from '../ir/types.js';
import {
  assertionShape,
  isDocumentationKeyword,
  NAMED_SCHEMA_MAPS,
  SCHEMA_KEYWORDS,
  SCHEMA_LIST_KEYWORDS,
} from '../utils/schema-shape.js';
import { conjoinSchemaRules, constraintSchema, evaluatedProperties } from '../utils/schema-rules.js';
import { localClosure } from '../utils/object-closure.js';
import { defaultShift } from './classify.js';
import { admits, constraintsTightened, integerBounds, KEYWORDS_BY_TYPE } from './constraints.js';
import {
  filterMultiples,
  nestedUnions,
  retainConjunctions,
  retainsMultiples,
  unionConjuncts,
} from './wire-conjunctions.js';
import {
  arrayItems,
  readsMixedMembers,
  type References,
  retainItemScopes,
  scopeItems,
  selectItems,
} from './wire-items.js';
import { completeMapping, componentKey, mappedBranch, parentDispatches } from '../utils/discriminator.js';

// Keep additional rules separate from raw allOf members still awaiting resolution.
const repeated = Symbol('conjoined rules');
// Splitting a union copies its sibling rules into each branch. Keep their
// original scope even when an allOf member supplied the rule.
const scopedRule = Symbol('scoped unevaluatedProperties');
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

// A conjunction of patterns is a set of separate assertions. Never
// evaluate a regular expression supplied by the document.
const patterns = Symbol('patterns');
const nullSpelling = Symbol('empty parameter value from null');
function assertedPatterns(schema: WireObject & { [patterns]?: string[] }): string[] {
  return schema[patterns] ?? (typeof schema.pattern === 'string' ? [schema.pattern] : []);
}

function allowsType(types: unknown[], type: unknown): boolean {
  return !types.length || types.includes(type) || (type === 'integer' && types.includes('number'));
}

function hasUnion(schema: WireObject): boolean {
  return Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf);
}

function intersectTypes(a: WireObject, b: WireObject, combined: WireObject) {
  const left = types(a, false);
  const right = types(b, false);
  if (!left.length || !right.length) return;
  // Consider both lists so that number intersected with integer keeps integer.
  const common = [...new Set([...left, ...right])].filter((t) => allowsType(left, t) && allowsType(right, t));
  delete combined.nullable;
  combined.type = common.length === 1 ? common[0] : common;
  if (!common.length) {
    delete combined.const;
    combined.enum = [];
  }
}

// The conjunctions with a 3.0 flag `nullable` from a schema object that has
// no `type` and no union, as in `{ nullable: true, allOf: [...] }`. The
// comparison reads that flag as the flag of the whole conjunction.
const looseFlags = new WeakSet<WireObject>();

/** Keep or remove the 3.0 flag `nullable` of a conjunction that has one
 * `type` or none. The merge of the two operands gives the flag of one
 * operand to the other operand. The flag beside a union with no `type` is
 * one more null member of that union. It is not a flag for the `type` of
 * the other operand. A value must pass the two operands, so null passes
 * only when that `type` accepts it. */
function conjoinFlag(left: WireObject, right: WireObject, combined: WireObject) {
  const typed = [left, right].filter((schema) => types(schema, false).length);
  // Two types give their common types, with null only when the two have it.
  if (typed.length === 2) return;
  // A flag with no `type` and no union beside it stays, in each order of
  // the operands.
  const loose = (schema: WireObject) =>
    schema.nullable === true && (looseFlags.has(schema) || !(typed.includes(schema) || hasUnion(schema)));
  if (loose(left) || loose(right)) {
    if (combined.nullable === true) looseFlags.add(combined);
    return;
  }
  const union = typed[0] === left ? right : left;
  if (typed.length && !types(typed[0], false).includes('null') && hasUnion(union) && union.nullable === true)
    delete combined.nullable;
}

// A catch-all exempts only names and patterns declared in its own member.
// Keep its patterns for names introduced by later allOf members.
const catchAlls = Symbol('local catch-alls');
function localRules(schema: WireObject & { [catchAlls]?: WireObject[] }): WireObject[] {
  return schema[catchAlls] ?? (schema.additionalProperties === undefined ? [] : [schema]);
}

function hasLocalScope(schema: WireObject) {
  return equal(schema.unevaluatedPropertiesScope, localClosure(schema).unevaluatedPropertiesScope);
}

// After selecting alternatives and combining allOf, an unevaluated rule
// with exactly the visible names and patterns as exemptions can use the
// regular additionalProperties comparison, including nested value limits.
function localCatchAll(schema: WireObject): WireObject {
  if (
    schema.unevaluatedProperties === undefined ||
    schema.additionalProperties !== undefined ||
    extraRules(schema)?.some((rule) => rule.unevaluatedProperties !== undefined) ||
    !hasLocalScope(schema)
  )
    return schema;
  const { unevaluatedProperties, unevaluatedPropertiesScope: _scope, ...rest } = schema;
  return { ...rest, additionalProperties: unevaluatedProperties };
}

// A name outside every declared scope must satisfy either form of closure.
function catchAll(schema: WireObject, doc: WireObject) {
  if (
    [schema, ...(extraRules(schema) ?? [])].some(
      (rule) => rule.unevaluatedPropertiesScope !== true && resolve(doc, rule.unevaluatedProperties) === false,
    )
  )
    return false;
  return schema.additionalProperties;
}

function fallbackRules(schema: WireObject, name: string): unknown[] {
  const rules: unknown[] = [];
  for (const member of localRules(schema)) {
    const match = matchingPatterns(member, name);
    if (!match.rules.length && !match.unknown) rules.push(member.additionalProperties);
  }
  return rules;
}

// A catch-all applies across the whole pattern if the local patterns
// are disjoint, and only on the uncovered portion if they overlap.
// Without a rule for the pattern itself, the catch-alls are the only
// rules. Do not make a new schema object for that case. A recursive
// schema ends only when each visit gives the same objects to includes.
function patternRules(schema: WireObject, pattern: string, rule: unknown, pair: typeof conjunction) {
  const join = (current: unknown, extra: unknown) => (current === undefined ? extra : pair(current, extra));
  let shared = rule;
  let remainder = rule;
  for (const member of localRules(schema)) {
    const local = Object.keys(object(member.patternProperties));
    if (local.some((other) => coversPattern(other, pattern))) continue;
    if (local.every((other) => disjointPatterns(pattern, other))) shared = join(shared, member.additionalProperties);
    remainder = join(remainder, member.additionalProperties);
  }
  return { shared, remainder };
}

function conjoinFields(a: WireObject, b: WireObject, combined: WireObject, pair: typeof conjunction) {
  const scopes = [...localRules(a), ...localRules(b)];
  if (scopes.length) Object.assign(combined, { [catchAlls]: scopes });
  if (!a.properties && !b.properties) return;
  const left = object(a.properties);
  const right = object(b.properties);
  const fields = { ...left, ...right };
  for (const name of Object.keys(fields)) {
    if (Object.hasOwn(left, name) && Object.hasOwn(right, name)) {
      fields[name] = pair(left[name], right[name]);
    } else {
      const other = Object.hasOwn(left, name) ? b : a;
      for (const rule of fallbackRules(other, name)) fields[name] = pair(fields[name], rule);
    }
  }
  combined.properties = fields;
}

// In 3.0 a boolean flag modifies only the bound in its own declaration.
// Convert it before taking the strongest inclusive and exclusive limits.
function numericBounds(schema: WireObject): WireObject {
  if (typeof schema.exclusiveMinimum !== 'boolean' && typeof schema.exclusiveMaximum !== 'boolean') return schema;
  const result = { ...schema };
  for (const [bound, flag] of [
    ['minimum', 'exclusiveMinimum'],
    ['maximum', 'exclusiveMaximum'],
  ]) {
    if (typeof schema[flag] !== 'boolean') continue;
    if (schema[flag] && typeof schema[bound] === 'number') result[flag] = schema[bound];
    else delete result[flag];
  }
  return result;
}

function conjoin(left: WireObject, right: WireObject, pair = conjunction): WireObject {
  const a = numericBounds(left);
  const b = numericBounds(right);
  const combined = { ...a, ...b };
  retainItemScopes(a, b, combined);
  retainConjunctions(a, b, combined, pair);
  const allPatterns = [...new Set([...assertedPatterns(a), ...assertedPatterns(b)])];
  if (allPatterns.length > 1) {
    delete combined.pattern;
    Object.assign(combined, { [patterns]: allPatterns });
  }
  const allowedA = values(a, false);
  const allowedB = values(b, false);
  if (allowedA && allowedB) {
    delete combined.const;
    combined.enum = allowedA.filter((x) => allowedB.some((y) => equal(x, y)));
  }
  intersectTypes(a, b, combined);
  conjoinFlag(left, right, combined);
  const allowed = values(combined, false);
  if (allowed && combined.type) {
    const target = types(combined, false);
    const valid = allowed.filter((v) => allowsType(target, valueType(v)));
    if (valid.length !== allowed.length) {
      delete combined.const;
      combined.enum = valid;
    }
  }
  conjoinFields(a, b, combined, pair);
  for (const key of ['items', 'additionalProperties']) {
    if (a[key] !== undefined && b[key] !== undefined) combined[key] = pair(a[key], b[key]);
  }
  for (const key of ['patternProperties', 'dependentRequired']) {
    if (!a[key] || !b[key]) continue;
    const right = object(b[key]);
    const fields = { ...object(a[key]), ...right };
    for (const [name, field] of Object.entries(object(a[key]))) {
      if (!Object.hasOwn(right, name)) continue;
      const other = right[name];
      fields[name] =
        key === 'dependentRequired' && Array.isArray(field) && Array.isArray(other)
          ? [...new Set([...field, ...other])]
          : pair(field, other);
    }
    combined[key] = fields;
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

function internConjunctions() {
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
  return pair;
}

/** Resolve each declaration once. A recursive allOf contributes its own
 * keywords once, with the other members still compared on this pass. */
export function declarations(doc: WireObject) {
  const pair = internConjunctions();
  const join = (a: WireObject, b: WireObject) => conjoin(a, b, pair);
  // Scope each rule before its declaring member is combined with another
  // schema. Keywords beside a 3.1 reference can see the target's fields.
  function scoped(schema: WireObject, target?: WireObject): WireObject {
    if (schema.unevaluatedProperties === undefined && schema.unevaluatedItems === undefined) return schema;
    const scope = target
      ? { ...schema, allOf: [target, ...(Array.isArray(schema.allOf) ? schema.allOf : [])] }
      : schema;
    const withItems = scopeItems(schema, scope);
    if (schema.unevaluatedProperties === undefined || scopedRule in schema) return withItems;
    return {
      ...withItems,
      [scopedRule]: scope,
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
    const raw = resolve(doc, value, (target, own) => join(scoped(target), scoped(own, target)));
    const resolved = raw && typeof raw === 'object' ? scoped(object(raw)) : raw;
    const schema = object(resolved);
    if (Array.isArray(schema.enum) && !schema.enum.length) return false;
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
      const combined = join(object(result), object(part));
      if (Array.isArray(combined.enum) && !combined.enum.length) {
        result = false;
        break;
      }
      result = combined;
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

export function values(schema: WireObject, parameter: boolean): unknown[] | undefined {
  const allowed = Object.hasOwn(schema, 'const')
    ? [schema.const]
    : Array.isArray(schema.enum)
      ? schema.enum
      : undefined;
  if (!parameter) return allowed;
  // Match types() below: only booleans share their type with their wire
  // spelling. Keep numbers and null typed when checking enum membership.
  if (allowed) return allowed.map((value) => (typeof value === 'boolean' ? String(value) : value));
  return schema.type === 'boolean' ? ['true', 'false'] : undefined;
}

/** Give the HTTP text of a value of a parameter with `schema`. A style
 * writes a boolean and a number as text. `levels` counts the levels that
 * have a text: 0 keeps the JSON value, 1 reads the value itself, and 2
 * also reads each item of an array and each property value of an object.
 * Only a whole parameter value can have the empty text for null. */
function httpText(value: unknown, levels: number, emptyNull = false): unknown {
  if (levels < 1) return value;
  if (value === null) return emptyNull ? '' : value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (levels < 2 || typeof value !== 'object') return value;
  const member = (entry: unknown) => httpText(entry, levels - 1);
  if (Array.isArray(value)) return value.map(member);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, member(entry)]));
}

function types(schema: WireObject, parameter: boolean): unknown[] {
  const types = Array.isArray(schema.type) ? [...schema.type] : schema.type ? [schema.type] : [];
  if (schema.nullable === true && types.length) types.push('null');
  return parameter ? types.map((t) => (t === 'boolean' ? 'string' : t)) : types;
}

function acceptsValues(a: WireObject, b: WireObject, spelled: number, namedEnum: boolean): boolean {
  const parameter = spelled > 0;
  // A null branch offers a single value even without an explicit enum.
  const sent = values(a, parameter) ?? (a.type === 'null' ? [null] : undefined);
  const allowed = values(b, parameter);
  const target = types(b, parameter);
  const acceptsType = (type: unknown) => allowsType(target, type);

  if (allowed && !namedEnum) {
    if (!sent) return false;
    if (parameter) {
      // A finite set of parameter values is a set of HTTP spellings. Check
      // the matching receiver value against its own declared type.
      const spelling = (v: unknown) => httpText(v, spelled);
      return sent.every((v) => allowed.some((w) => acceptsType(valueType(w)) && equal(spelling(v), spelling(w))));
    }
    if (!sent.every((v) => allowed.some((w) => equal(v, w)))) return false;
  }
  if (sent) {
    return sent.every(
      (v) => acceptsType(valueType(v)) || (parameter && typeof v === 'number' && acceptsType('string')),
    );
  }
  const source = types(a, parameter);
  return (!target.length || source.length > 0) && source.every(acceptsType);
}

/** Only prove exclusivity from incompatible types, disjoint finite values
 * or a shared required property with disjoint values. */
function distinctValues(a: WireObject, b: WireObject, spelled: number): boolean {
  const parameter = spelled > 0;
  const av = values(a, parameter);
  const bv = values(b, parameter);
  const spelling = (v: unknown) => httpText(v, spelled);
  if (av && bv && !av.some((v) => bv.some((w) => equal(spelling(v), spelling(w))))) return true;
  const left = av ? av.map(valueType) : types(a, parameter);
  const right = bv ? bv.map(valueType) : types(b, parameter);
  const family = (type: unknown) => {
    if (type === 'integer' || type === 'number') return parameter ? 'string' : 'number';
    return type;
  };
  return !!left.length && !!right.length && !left.some((x) => right.some((y) => family(x) === family(y)));
}

// A branch or its discriminator field can itself be a union.
// Every possible value on one side must exclude every value on the other.
function leafChoices(value: unknown, read: (input: unknown) => unknown): WireObject[] {
  const queue = [value];
  const seen = new Set<unknown>();
  const result: WireObject[] = [];
  for (const entry of queue) {
    const field = object(read(entry));
    if (seen.has(field)) continue;
    seen.add(field);
    const alternatives = field.oneOf ?? field.anyOf;
    if (!Array.isArray(alternatives)) result.push(field);
    else {
      queue.push(...alternatives);
      if (field.nullable === true) result.push({ type: 'null' });
    }
  }
  return result.length ? result : [{}];
}

/** Tell if the comparison of a union is not exact somewhere below `root`.
 * Look at each schema that the root can reach, through each keyword.
 * The value of an annotation, a `default`, a `const` or an `enum` is data
 * and not a schema, so the walk does not go into it. A key of `properties`
 * and of each other map of names is a name and not a keyword. At a place
 * that is not known as the place of a schema, the walk reads each key.
 *
 * A union that reaches itself through its own branches: `includes` takes
 * the second visit of one pair as a pass. That is not correct for a
 * receiving union that is one of its own branches, because each source then
 * passes. Below a rule beside a union, `branches` makes a new declaration
 * for each branch, so no pair comes back and the walk does not end.
 *
 * The flag `nullable` without a `type` beside it: the comparison reads it
 * as one more null member of a union. That member does not get the rules
 * beside the union. */
function inexactUnions(doc: WireObject, root: unknown, read: (input: unknown) => unknown): boolean {
  const open = new Set<unknown>();
  const closed = new Set<unknown>();
  function cycle(value: WireObject): boolean {
    for (const union of unionConjuncts(value) ?? [value]) {
      const members = union.oneOf ?? union.anyOf;
      if (!Array.isArray(members) || closed.has(members)) continue;
      if (open.has(members)) return true;
      open.add(members);
      if (members.some((member) => cycle(object(read(member))))) return true;
      open.delete(members);
      closed.add(members);
    }
    return false;
  }
  const data = (key: string) => isDocumentationKeyword(key) || key === 'default' || key === 'const' || key === 'enum';
  const schemas = new Set<unknown>();
  const others = new Set<unknown>();
  const pending: [value: unknown, known: boolean][] = [[root, true]];
  for (const [value, known] of pending) {
    const seen = known ? schemas : others;
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const child of value) pending.push([child, known]);
      continue;
    }
    const schema = object(value);
    if (schema.nullable === true && schema.type === undefined) return true;
    if ((Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) && cycle(schema)) return true;
    if (typeof schema.$ref === 'string') pending.push([pointer(doc, schema.$ref), true]);
    for (const [key, child] of Object.entries(schema)) {
      if (!known) pending.push([child, false]);
      else if (data(key)) continue;
      else if (NAMED_SCHEMA_MAPS.has(key) && child && typeof child === 'object' && !Array.isArray(child))
        for (const named of Object.values(child)) pending.push([named, true]);
      else pending.push([child, SCHEMA_KEYWORDS.has(key) || SCHEMA_LIST_KEYWORDS.has(key)]);
    }
  }
  return false;
}

// With two branches whose assertions only apply to objects, every
// non-object matches at least twice and therefore fails oneOf.
// The scope symbol records where unevaluatedProperties applies. It is not
// an assertion, so a branch that has it can still be an object-only branch.
const objectRules = new Set<PropertyKey>([
  scopedRule,
  '$comment',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  'xml',
  '$anchor',
  '$defs',
  '$id',
  '$schema',
  'nullable',
  'properties',
  'required',
  'patternProperties',
  'additionalProperties',
  ...KEYWORDS_BY_TYPE.object,
]);
function oneOfRequiresObject(schema: WireObject, read: (value: unknown) => unknown): boolean {
  if (!Array.isArray(schema.oneOf) || schema.nullable === true) return false;
  let matches = 0;
  for (const member of schema.oneOf) {
    const branch = read(member);
    if (branch === false) continue;
    const keys = Reflect.ownKeys(object(branch));
    if (!keys.every((key) => objectRules.has(key) || (typeof key === 'string' && isDocumentationKeyword(key))))
      continue;
    if (++matches === 2) return true;
  }
  return false;
}

// Strip only top-level annotations. Keep enum values, request defaults
// and symbol-keyed assertions carried over from conjunctions.
function enumShape(value: unknown, ignoreDefault: boolean) {
  const schema = { ...object(value) };
  if (ignoreDefault) delete schema.default;
  for (const key of Object.keys(schema)) {
    if (isDocumentationKeyword(key) || key === 'deprecated') delete schema[key];
  }
  return schema;
}

// Read a string that also permits null as its string part. An open string
// permits null through its type list or the 3.0 flag. An enum must list
// null too, or have the flag. A sibling assertion on the whole type list
// can still reject null.
function nullableString(schema: WireObject): WireObject | undefined {
  const members = schema.enum;
  if (members !== undefined && (!Array.isArray(members) || (!members.includes(null) && schema.nullable !== true)))
    return;
  if (schema.const !== undefined || schema.not !== undefined || schema.if !== undefined || extraRules(schema)) return;
  const declared = types(schema, false);
  if (declared.length !== 2 || !declared.includes('null') || !declared.includes('string')) return;
  const result: WireObject = { ...schema, type: 'string' };
  if (Array.isArray(members)) result.enum = members.filter((value) => value !== null);
  delete result.nullable;
  return result;
}

function sameOpenMembers(alternatives: WireObject[], closed: WireObject) {
  if (!Array.isArray(closed.enum) || closed.type === undefined) return false;
  const primitive = { ...closed };
  delete primitive.enum;
  return alternatives.some((x) => equal(x, closed)) && alternatives.some((x) => equal(x, primitive));
}

// Opening an enum keeps the same documented values. Both sides can
// declare null separately or include it in the enum itself. The open
// side can also put null on its open string.
function opensEnum(alternatives: WireObject[], targets: WireObject[]): boolean {
  if (!targets.length) return false;
  if (targets.length === 1 && alternatives.length === 2 && sameOpenMembers(alternatives, targets[0])) return true;
  const nil = { type: 'null' };
  const pair = alternatives.filter((branch) => !equal(branch, nil));
  if (pair.length !== 2) return false;
  const normalized = pair.map(nullableString);
  if (alternatives.length === 2 && !normalized.some(Boolean)) return false;
  const members = pair.map((branch, i) => normalized[i] ?? branch);
  if (targets.length === 2) {
    if (!targets.some((branch) => equal(branch, nil))) return false;
    const closed = targets.find((branch) => branch.type === 'string' && branch.nullable !== true);
    return !!closed && sameOpenMembers(members, closed);
  }
  const closed = nullableString(targets[0]);
  return !!closed && sameOpenMembers(members, closed);
}

/** Tell if a schema accepts null (`true`) or refuses null (`false`), as the
 * comparison reads the schema. The result is `undefined` when the
 * comparison cannot show one of the two. */
function acceptsNull(
  value: unknown,
  read: (input: unknown) => unknown,
  open = new Set<unknown>(),
): boolean | undefined {
  const resolved = read(value);
  if (resolved === false) return false;
  const schema = object(resolved);
  const members = schema.oneOf ?? schema.anyOf;
  // The flag beside a union is one more alternative, which `branches`
  // gives without the rules beside the union.
  if (Array.isArray(members) && schema.nullable === true && !unionConjuncts(schema)) return true;
  const declared = types(schema, false);
  if (declared.length && !declared.includes('null')) return false;
  if (values(schema, false)?.includes(null) === false) return false;
  // A reference with no target, a rule that reads the value and two
  // unions in one conjunction give no answer. A union that comes back to
  // itself gives none.
  if (schema.$ref !== undefined || hasRule(schema, VALUE_RULES) || unionConjuncts(schema) || open.has(schema))
    return undefined;
  if (!Array.isArray(members)) return true;
  open.add(schema);
  const answers = members.map((member) => acceptsNull(member, read, open));
  open.delete(schema);
  const accepting = answers.filter((answer) => answer === true).length;
  // Null must match one member of an `anyOf`, and only one member of a `oneOf`.
  if (!Array.isArray(schema.oneOf)) {
    if (accepting) return true;
  } else if (accepting > 1) return false;
  return answers.includes(undefined) ? undefined : accepting === 1;
}

const NULL_MEMBER = JSON.stringify(assertionShape({ type: 'null' }));

/** Tell if two `oneOf` lists have the same alternatives, so that a value
 * matches the same number of them in the two unions. `nulls` tells, for
 * each member of the union it gets, if that member accepts null.
 *
 * The 3.0 flag `nullable` beside one of the unions is one more member that
 * accepts only null. Thus a list with the flag is the same as that list
 * with a `{ type: 'null' }` member. A list with the flag is also the same
 * as the list without the flag when exactly one member accepts null: the
 * union then accepts null without the flag, so the flag adds no value.
 * With no such member, and with two or more, only the flag lets null pass. */
function sameAlternatives(
  sender: WireObject,
  before: WireObject,
  receiver: WireObject,
  after: WireObject,
  nulls: (union: WireObject) => (boolean | undefined)[],
): boolean {
  if (!Array.isArray(before.oneOf) || !Array.isArray(after.oneOf)) return false;
  const keys = (doc: WireObject, members: unknown[]) =>
    members
      .map((member) =>
        JSON.stringify(
          assertionShape(constraintSchema(member, (ref) => pointer(doc, ref), String(doc.openapi).startsWith('3.1'))),
        ),
      )
      .sort();
  const left = keys(sender, before.oneOf);
  const right = keys(receiver, after.oneOf);
  if ((before.nullable === true) === (after.nullable === true)) return equal(left, right);
  const [flagged, plain, union] = before.nullable === true ? [left, right, before] : [right, left, after];
  if (equal([...flagged, NULL_MEMBER].sort(), plain)) return true;
  if (!equal(flagged, plain)) return false;
  const answers = nulls(union);
  return !answers.includes(undefined) && answers.filter(Boolean).length === 1;
}

const metacharacter = /[.*+?^$(){}|[\]\\]/;
const lineTerminator = /[\n\r\u2028\u2029]/;

/** Recognize literal property patterns without executing a regex from the
 * document. Unknown patterns cannot prove that a new field is redundant. */
function literalPattern(pattern: string) {
  const anchoredStart = pattern.startsWith('^');
  const anchoredEnd = pattern.endsWith('$');
  let text = pattern.slice(anchoredStart ? 1 : 0, anchoredEnd ? -1 : undefined);
  const leading = text.startsWith('.*');
  if (leading) text = text.slice(2);
  const trailing = text.endsWith('.*');
  if (trailing) text = text.slice(0, -2);
  if (metacharacter.test(text)) return undefined;
  return {
    text,
    anchoredStart,
    anchoredEnd,
    leading,
    trailing,
    start: anchoredStart && !leading,
    end: anchoredEnd && !trailing,
  };
}

// A fixed prefix with simple character classes can cover a literal
// prefix. Read one token per character, never executing a document regex.
// Ranges, negation, quantifiers and other expressions remain unknown.
function coversLiteralPrefix(pattern: string, prefix: string): boolean {
  if (!pattern.startsWith('^')) return false;
  for (let i = 1, j = 0; i < pattern.length; i++, j++) {
    if (j >= prefix.length) return false;
    if (pattern[i] === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end < 0) return false;
      const choices = pattern.slice(i + 1, end);
      if (!/^[a-zA-Z0-9_]+$/.test(choices) || !choices.includes(prefix[j])) return false;
      i = end;
    } else if (metacharacter.test(pattern[i]) || pattern[i] !== prefix[j]) return false;
  }
  return true;
}

/** Read the literal text at the two ends of a pattern that
 * literalPattern cannot read. Each match starts with the prefix and ends
 * with the suffix. Stop at the first metacharacter, and never execute a
 * regex from the document. */
function literalEnds(pattern: string): { prefix?: string; suffix?: string } {
  // An alternative does not have the anchor of the other alternative.
  if (pattern.includes('|')) return {};
  const ends: { prefix?: string; suffix?: string } = {};
  if (pattern.startsWith('^')) {
    let stop = 1;
    while (stop < pattern.length && !metacharacter.test(pattern[stop])) stop++;
    const literals = Array.from(pattern.slice(1, stop));
    // A quantifier applies to the last literal, which can then be absent.
    if (stop < pattern.length && '*+?{'.includes(pattern[stop])) literals.pop();
    ends.prefix = literals.join('');
  }
  // An escaped dollar sign is a literal and not an anchor.
  if (pattern.endsWith('$') && pattern[pattern.length - 2] !== '\\') {
    let start = pattern.length - 1;
    while (start > 0 && !metacharacter.test(pattern[start - 1])) start--;
    // An escape can use one or more of the characters after the backslash.
    ends.suffix = pattern[start - 1] === '\\' ? '' : pattern.slice(start, -1);
  }
  return ends;
}

/** Show that no name with a line terminator can match. Between the two
 * anchors, each character must come from a literal, a dot or a simple
 * class, with an optional quantifier. Other expressions remain unknown. */
function singleLine(pattern: string): boolean {
  if (!pattern.startsWith('^') || !pattern.endsWith('$')) return false;
  const end = pattern.length - 1;
  let i = 1;
  while (i < end) {
    if (pattern[i] === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close < 0 || close >= end || !/^[a-zA-Z0-9_-]+$/.test(pattern.slice(i + 1, close))) return false;
      i = close + 1;
    } else {
      if (pattern[i] !== '.' && (metacharacter.test(pattern[i]) || lineTerminator.test(pattern[i]))) return false;
      i++;
    }
    if (i < end && pattern[i] === '{') {
      const close = pattern.indexOf('}', i + 1);
      if (close < 0 || close >= end || !/^[0-9]+(,[0-9]*)?$/.test(pattern.slice(i + 1, close))) return false;
      i = close + 1;
    } else if (i < end && '*+?'.includes(pattern[i])) i++;
    else continue;
    // A lazy quantifier matches the same characters.
    if (i < end && pattern[i] === '?') i++;
  }
  return true;
}

// The other pattern is unreadable, but its literal ends give a set of
// names that contains each match. The local pattern must cover that set.
function coversUnreadable(a: NonNullable<ReturnType<typeof literalPattern>>, pattern: string): boolean {
  // An empty literal without the two anchors matches each name.
  if (a.text === '' && !(a.anchoredStart && a.anchoredEnd)) return true;
  // An anchored wildcard cannot cross a line terminator.
  if ((a.leading && a.anchoredStart) || (a.trailing && a.anchoredEnd)) {
    if (!singleLine(pattern)) return false;
    if (a.text === '') return true;
  }
  if (a.start && a.end) return false;
  const { prefix, suffix } = literalEnds(pattern);
  if (a.start) return prefix !== undefined && prefix.startsWith(a.text);
  if (a.end) return suffix !== undefined && suffix.endsWith(a.text);
  return !!prefix?.includes(a.text) || !!suffix?.includes(a.text);
}

// Unknown overlap leaves the catch-all on the possibly uncovered part.
// Only skip it when the local pattern covers every matching name.
function coversPattern(local: string, pattern: string): boolean {
  if (local === pattern) return true;
  const a = literalPattern(local);
  const b = literalPattern(pattern);
  if (!b) return !!a && coversUnreadable(a, pattern);
  if (!a) return b.start && coversLiteralPrefix(local, b.text);
  if (b.start && b.end) return matchesName(local, b.text) !== false;
  if (a.start && a.end) return false;
  if (a.start) return b.start && b.text.startsWith(a.text);
  if (a.end) return b.end && b.text.endsWith(a.text);
  return b.text.includes(a.text);
}

function disjointPatterns(first: string, second: string): boolean {
  const a = literalPattern(first);
  const b = literalPattern(second);
  if (!a || !b) return false;
  if (a.start && a.end) return matchesName(second, a.text) === false;
  if (b.start && b.end) return matchesName(first, b.text) === false;
  if (a.start && b.start) return !a.text.startsWith(b.text) && !b.text.startsWith(a.text);
  if (a.end && b.end) return !a.text.endsWith(b.text) && !b.text.endsWith(a.text);
  return false;
}

function matchesName(pattern: string, key: string): boolean | undefined {
  const literal = literalPattern(pattern);
  if (!literal) return undefined;
  const { text, anchoredStart, anchoredEnd, leading, trailing, start, end } = literal;
  // An anchored wildcard cannot cross an ECMAScript line terminator.
  // Without the anchor it can match zero characters beside the literal.
  if (((leading && anchoredStart) || (trailing && anchoredEnd)) && lineTerminator.test(key)) {
    if (lineTerminator.test(text)) return undefined;
    if (anchoredStart && anchoredEnd) return false;
    const parts = key.split(lineTerminator);
    return (anchoredStart ? parts[0] : parts[parts.length - 1]).includes(text);
  }
  if (start && end) return key === text;
  if (start) return key.startsWith(text);
  if (end) return key.endsWith(text);
  return key.includes(text);
}

function matchingPatterns(schema: WireObject, key: string) {
  const rules: unknown[] = [];
  let unknown = false;
  for (const [pattern, rule] of Object.entries(object(schema.patternProperties))) {
    const matched = matchesName(pattern, key);
    if (matched === undefined) unknown = true;
    else if (matched) rules.push(rule);
  }
  return { rules, unknown };
}

// A required name cannot appear in a closed object unless a declaration
// or a pattern covers it. Unknown patterns may still cover the name.
function forbidsRequired(schema: WireObject, required: unknown[]): boolean {
  // An unevaluated rule closes the same keys only if its full set of
  // exemptions matches the local properties and patterns. A conditional
  // or a sibling applicator can otherwise admit the required name.
  const locallyClosed = schema.unevaluatedProperties === false && hasLocalScope(schema);
  if (schema.additionalProperties !== false && !locallyClosed) return false;
  return required.some((key) => {
    if (typeof key !== 'string' || Object.hasOwn(object(schema.properties), key)) return false;
    const { rules, unknown } = matchingPatterns(schema, key);
    return !unknown && !rules.length;
  });
}

/** Check declarations that necessarily apply when the key is present.
 * An optional trigger for a different property cannot exempt this one. */
function unnamedField(schema: WireObject, key: string, read: (value: unknown) => unknown, pair: typeof conjunction) {
  const { rules, unknown } = matchingPatterns(schema, key);
  if (rules.length) rules.push(...fallbackRules(schema, key));
  if (!rules.length && schema.additionalProperties === undefined) {
    const queue = [schema];
    const seen = new Set<WireObject>();
    for (const current of queue) {
      if (seen.has(current)) continue;
      seen.add(current);
      if (current !== schema) {
        const fields = object(current.properties);
        const patterns = matchingPatterns(current, key).rules;
        if (Object.hasOwn(fields, key)) rules.push(fields[key]);
        else if (!patterns.length && current.additionalProperties !== undefined)
          rules.push(current.additionalProperties);
        rules.push(...patterns);
      }
      for (const rule of [current, ...(extraRules(current) ?? [])]) {
        const test = read(rule.if);
        if (test === true || (test && typeof test === 'object' && !Object.keys(test).length))
          queue.push(object(read(rule.then)));
        else if (test === false) queue.push(object(read(rule.else)));
        for (const [trigger, child] of Object.entries(object(rule.dependentSchemas))) {
          if (trigger === key || (Array.isArray(current.required) && current.required.includes(trigger)))
            queue.push(object(read(child)));
        }
      }
    }
  }
  if (rules.length) return { covered: true, rule: rules.reduce(pair) };
  return { covered: false, rule: unknown ? undefined : (schema.additionalProperties ?? schema.unevaluatedProperties) };
}

// Resolve a parent where it is referenced, never through the flattened
// child. An inherited discriminator on Cat does not make Cat another Pet.
const dispatchIndexes = new WeakMap<
  WireObject,
  {
    parents: ReturnType<typeof parentDispatches>;
    named: Set<unknown>;
  }
>();

export function dispatchTables(doc: WireObject, source: unknown) {
  const schemas = object(object(doc.components).schemas);
  let index = dispatchIndexes.get(doc);
  if (!index) {
    index = {
      parents: parentDispatches(schemas, String(doc.openapi).startsWith('3.1')),
      named: new Set(Object.values(schemas)),
    };
    dispatchIndexes.set(doc, index);
  }
  // Walk the raw declarations. Resolving first loses identity when a
  // reference has siblings. Only inline wrappers forward their allOf
  // members' dispatch, since a named child has its own identity.
  const tables = [];
  const pending = new Set([source]);
  for (const entry of pending) {
    const dispatch = index.parents.get(entry);
    if (dispatch) {
      tables.push({ ...dispatch, schemas });
      continue;
    }
    const member = object(entry);
    if (typeof member.$ref === 'string') {
      pending.add(pointer(doc, member.$ref));
      if (!String(doc.openapi).startsWith('3.1')) continue;
    }
    if (index.named.has(entry) || !Array.isArray(member.allOf)) continue;
    for (const part of member.allOf) pending.add(part);
  }
  return tables;
}

type DispatchTable = ReturnType<typeof dispatchTables>[number];

/** Every sender table must have a reader, and every receiver requirement
 * needs a compatible sender. Equivalent requirements can share a match.
 * Keep the direction of the schema check the same in both passes. */
function compatibleDispatch(
  from: DispatchTable[],
  to: DispatchTable[],
  includes: (left: unknown, right: unknown) => boolean,
) {
  function accepts(a: DispatchTable, b: DispatchTable) {
    if (a.property !== b.property) return false;
    for (const [value, child] of a.mapping) {
      const target = b.mapping.get(value);
      if (target === undefined || !includes(a.schemas[child], b.schemas[target])) return false;
    }
    return true;
  }
  return from.every((a) => to.some((b) => accepts(a, b))) && to.every((b) => from.some((a) => accepts(a, b)));
}

/** Follow a nullable wrapper through its one non-null alternative. The
 * declaration reader resolves references and allOf at every level. */
function discriminatorPin(field: unknown, read: (value: unknown) => unknown): string | undefined {
  const seen = new Set<unknown>();
  let current = read(field);
  while (!seen.has(current)) {
    seen.add(current);
    const schema = object(current);
    const pins = values(schema, false)?.filter((v) => v !== null);
    if (pins?.length === 1 && typeof pins[0] === 'string') return pins[0];
    const alternatives = schema.oneOf ?? schema.anyOf;
    if (!Array.isArray(alternatives)) return undefined;
    const nonNull = alternatives.map(read).filter((member) => {
      const branch = object(member);
      const allowed = values(branch, false)?.map(valueType) ?? types(branch, false);
      return !allowed.length || allowed.some((type) => type !== 'null');
    });
    if (nonNull.length !== 1) return undefined;
    current = nonNull[0];
  }
  return undefined;
}

/**
 * One branch per discriminator value, so a sender's value must reach a
 * compatible branch with that value. A shape-identical sibling is no
 * substitute. Keep the original references for the recursive shape check.
 */
interface Branch {
  schema: unknown;
  property?: string;
  value?: string;
  pin?: string;
  aliasOf?: number;
}

function branches(
  doc: WireObject,
  schema: WireObject & { [scopedRule]?: WireObject },
  read: (value: unknown) => unknown,
): Branch[] | undefined {
  const members = schema.oneOf ?? schema.anyOf;
  if (!Array.isArray(members)) return undefined;
  const { oneOf: _one, anyOf: _any, nullable, discriminator, ...rest } = schema;
  // Each alternative must also satisfy the limits on the union itself.
  // Conjoined patterns live on a symbol, which Object.keys skips.
  const constrained = Reflect.ownKeys(rest).length > 0;
  const scope = schema[scopedRule];
  const variants: Branch[] = members.map((member) => {
    if (!constrained) return { schema: member };
    // The matching branch contributes its annotations only to rules that
    // originally enclosed this union. A sibling allOf rule cannot see it.
    const rules = scope
      ? {
          ...rest,
          unevaluatedPropertiesScope: evaluatedProperties(
            scope,
            (ref) => pointer(doc, ref),
            String(doc.openapi).startsWith('3.1'),
            { selected: { members, member } },
          ),
        }
      : rest;
    return { schema: { allOf: [selectItems(rules, members, member), member] } };
  });
  const { propertyName, mapping } = object(discriminator);
  if (typeof propertyName === 'string') {
    const keys = members.map((member) => componentKey(object(member).$ref));
    const branchKeys = new Set(keys);
    const explicit = new Map<string, string>();
    for (const [value, target] of Object.entries(object(mapping))) {
      if (typeof target === 'string')
        explicit.set(value, mappedBranch(object(object(doc.components).schemas), target, branchKeys));
    }
    const defaults: [string, string][] = [];
    for (const [i, key] of keys.entries()) {
      const fields = object(object(read(members[i])).properties);
      const pin = Object.hasOwn(fields, propertyName) ? discriminatorPin(fields[propertyName], read) : undefined;
      if (pin !== undefined) variants[i].pin = pin;
      const value = pin ?? key;
      if (value === undefined) continue;
      if (key === undefined) {
        // An inline variant can pin the property, but has no implicit name.
        variants[i].property = propertyName;
        variants[i].value = value;
      } else defaults.push([value, key]);
    }
    const byTarget = new Map<string, string[]>();
    for (const [value, target] of completeMapping(explicit, defaults)) {
      const aliases = byTarget.get(target) ?? [];
      aliases.push(value);
      byTarget.set(target, aliases);
    }
    for (const [i, key] of keys.entries()) {
      if (key === undefined) continue;
      const aliases = byTarget.get(key);
      if (!aliases) continue;
      variants[i].property = propertyName;
      variants[i].value = aliases[0];
      for (const value of aliases.slice(1)) variants.push({ ...variants[i], value, aliasOf: i });
    }
  }
  // The 3.0 nullable flag on a union also allows an untagged null.
  if (nullable === true) variants.push({ schema: { type: 'null' } });
  return variants;
}

/**
 * A standalone schema has no dispatch table. Compare the other branch's
 * tag as a constraint on its field, in the same direction as the rest of
 * the object. This also covers an implicit value on a plain string field.
 */
function branchSchema({ schema, property, value, pin }: Branch): unknown {
  // Reasserting a pin as an unconditional const would exclude a null
  // alternative the field declares alongside its string.
  if (property === undefined || pin === value) return schema;
  return { allOf: [schema, { properties: { [property]: { const: value } } }] };
}

// A type list can send values to different alternatives of a union.
// Intersect each type with the original schema so each branch retains
// its constraints and only the enum values of that type.
function sentTypes(schema: WireObject, source?: unknown): Branch[] {
  const declared = types(schema, false);
  // With no declared type, the enum itself tells us which types can be sent.
  // Group by actual type so a number branch doesn't also pick up integers.
  if (!declared.length && Array.isArray(schema.enum) && !Object.hasOwn(schema, 'const')) {
    const members = schema.enum;
    const kinds = new Set(members.map(valueType));
    if (kinds.size > 1) {
      return Array.from(kinds, (type) => ({
        schema: { ...schema, type, nullable: false, enum: members.filter((value) => valueType(value) === type) },
      }));
    }
  }
  if (declared.length < 2) return [{ schema }];
  // Keep the original union member in the intersection. A resolved copy
  // alone loses the parent identity dispatchTables needs to find its children.
  return declared.map((type) => ({
    schema: source === undefined ? conjoin(schema, { type }) : conjunction(source, { type }),
  }));
}

// After value inclusion, only the types the sender can produce can be
// affected by a restriction. An untyped schema still allows every type.
function applicableTypes(schema: WireObject) {
  const declared = types(schema, false);
  const finite = values(schema, false)?.map(valueType);
  const possible = (kind: string) => allowsType(declared, kind) && (!finite || finite.includes(kind));
  return {
    array: possible('array'),
    object: possible('object'),
    string: possible('string'),
    number: possible('number') || possible('integer'),
  };
}

// A bound on a finite parameter only matters if it excludes a value.
// Apply decidable assertions on the original JSON types before comparing
// HTTP spellings. Keep every other assertion for the ordinary comparison.
function finiteParameter(
  schema: WireObject,
  emptyNull: boolean,
  read: (input: unknown) => unknown,
  offered?: unknown[],
): WireObject {
  const declared = types(schema, false);
  let candidates = values(schema, false);
  if (!candidates && emptyNull && declared.length === 1 && declared[0] === 'null') candidates = [null];
  if (!candidates && declared.includes('boolean') && declared.every((t) => t === 'boolean' || t === 'null')) {
    candidates = declared.includes('null') ? [true, false, null] : [true, false];
  }
  if (!candidates && offered) {
    // An open receiver need only admit the spellings the sender offers.
    candidates = offered.map((v) => {
      if (emptyNull && v === '' && declared.includes('null')) return null;
      return typeof v === 'number' && !allowsType(declared, valueType(v)) && allowsType(declared, 'string')
        ? String(v)
        : v;
    });
    // A receiver may reject null yet accept the identical empty string.
    if (emptyNull && declared.includes('string') && declared.includes('null') && offered.includes('')) {
      candidates.push('');
    }
  }
  if (!candidates) return schema;
  if (candidates.some((v) => v !== null && typeof v === 'object')) {
    // An array with two equal items is no value of a schema with
    // `uniqueItems`. The rule compares JSON values: `[1, "1"]` stays, and
    // `["1", "1"]` goes, although the two arrays have one text. An array
    // that is too short or too long is no value also.
    if (!values(schema, false)) return schema;
    const { uniqueItems, minItems, maxItems } = schema;
    const repeats = (list: unknown[]) => list.some((x, i) => list.slice(i + 1).some((y) => equal(x, y)));
    const refused = (list: unknown[]) =>
      (uniqueItems === true && repeats(list)) ||
      (typeof minItems === 'number' && list.length < minItems) ||
      (typeof maxItems === 'number' && list.length > maxItems);
    if (!candidates.some((value) => Array.isArray(value) && refused(value))) return schema;
    const { const: _one, ...rest } = schema;
    return { ...rest, enum: candidates.filter((value) => !Array.isArray(value) || !refused(value)) };
  }
  const result: WireObject & { [patterns]?: string[]; [nullSpelling]?: boolean } = { ...numericBounds(schema) };
  const bounds = result as Constraints;
  let included = candidates.filter(
    (v) =>
      allowsType(declared, valueType(v)) && ((typeof v !== 'number' && typeof v !== 'string') || admits(bounds, v)),
  );
  for (const key of ['minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']) {
    delete result[key];
  }
  included = filterMultiples(result, included);
  // A negated string value can exclude '' without excluding null. Apply
  // decidable exclusions before those two values share an HTTP spelling.
  if (schema.not !== undefined) {
    const excluded = read(schema.not);
    const rule = object(excluded);
    const pattern = rule.pattern;
    const keys = Reflect.ownKeys(rule);
    if (
      (pattern === undefined ||
        (typeof pattern === 'string' &&
          included.every((value) => typeof value !== 'string' || matchesName(pattern, value) !== undefined))) &&
      keys.every(
        (key) =>
          typeof key === 'string' &&
          (['const', 'enum', 'type', 'nullable', 'minLength', 'maxLength', 'pattern'].includes(key) ||
            isDocumentationKeyword(key)),
      )
    ) {
      const choices = values(rule, false);
      const kinds = types(rule, false);
      included = included.filter(
        (value) =>
          excluded === false ||
          !allowsType(kinds, valueType(value)) ||
          (choices && !choices.some((choice) => equal(choice, value))) ||
          (typeof value === 'string' && typeof pattern === 'string' && !matchesName(pattern, value)) ||
          (typeof value === 'string' && !admits(rule as Constraints, value)),
      );
      delete result.not;
    }
  }
  const pending: string[] = [];
  for (const pattern of assertedPatterns(schema)) {
    const matches = included.map((v) => typeof v !== 'string' || matchesName(pattern, v));
    if (matches.includes(undefined)) pending.push(pattern);
    else included = included.filter((_, index) => matches[index]);
  }
  delete result.pattern;
  result[patterns] = pending;
  delete result.const;
  // Apply constraints to JSON values first. A string's minLength cannot
  // exclude a null in the same enum, even though null is sent as empty.
  if (emptyNull && included.includes(null)) {
    result[nullSpelling] = true;
    if (declared.length) result.type = declared.map((type) => (type === 'null' ? 'string' : type));
    delete result.nullable;
    included = included.map((v) => (v === null ? '' : v));
  }
  result.enum = included;
  return result;
}

// Matching HTTP spellings can have different types at each endpoint.
// A boolean can arrive as text and a finite numeric value can match its
// decimal spelling. Only rules on the receiving type constrain that read.
function parameterTypes(a: WireObject, b: WireObject, sent: ReturnType<typeof applicableTypes>) {
  const target = applicableTypes(b);
  const spellings = values(a, true);
  const text = spellings
    ? spellings.some((value) => typeof value === 'string' || typeof value === 'number')
    : allowsType(types(a, true), 'string');
  return {
    ...sent,
    string: target.string && text,
    number: target.number && (sent.number || (sent.string && values(b, false) !== undefined)),
  };
}

function evaluatesRemainder(schema: WireObject) {
  return (
    schema.unevaluatedProperties !== undefined ||
    extraRules(schema)?.some((r) => r.unevaluatedProperties !== undefined) === true
  );
}

function limits(
  schema: WireObject,
  doc: WireObject,
  applicable: ReturnType<typeof applicableTypes>,
  compareClosures: boolean,
): Constraints | undefined {
  const result: Constraints = { ...numericBounds(schema), allOf: extraRules(schema) };
  const read = (value: unknown) =>
    constraintSchema(value, (ref) => pointer(doc, ref), String(doc.openapi).startsWith('3.1'));
  function bind(rules: Constraints) {
    delete rules.unevaluatedItems; // Compared at each position by arrayItems.
    for (const key of Object.keys(applicable) as (keyof typeof applicable)[]) {
      if (!applicable[key]) for (const keyword of KEYWORDS_BY_TYPE[key]) delete rules[keyword];
    }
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
  // Keep each catch-all's original exceptions. The merged schema can
  // contain properties that an allOf sibling alone declared.
  if (compareClosures && applicable.object) {
    const closed = localRules(schema).filter((member) => resolve(doc, member.additionalProperties) === false);
    if (closed.length) result.allOf = [...(result.allOf ?? []), ...closed.map(localClosure)];
  }
  delete result.maxItems; // Compared with implicit tuple caps below.
  delete result.multipleOf; // Each divisor is checked independently.
  delete result.pattern; // Compared as a set of assertions, below.
  return schema.type === 'integer' ? integerBounds(result, { kind: 'primitive', type: 'integer' }) : result;
}

// For a webhook the handler reads an HTTP request and writes an HTTP
// response. Field visibility follows the HTTP message, independently of
// which endpoint writes the body.
export type BodySite = 'request' | 'response' | 'payload' | 'reply';
type SchemaSide = BodySite | 'string-response';
type ParameterMode = boolean | { style?: unknown; required?: boolean; content?: boolean };

// The styles of a parameter with `schema` give an HTTP text to the value,
// to each item of an array and to each property value of an object.
// OpenAPI does not define the text of a value below an item or a property
// value, so that value keeps its JSON type. Count the levels that have a
// text, from the parameter value down.
const SPELLED_LEVELS = 2;
const memberLevels = (spelled: number) => Math.max(spelled - 1, 0);

/** Tell if a type list holds `boolean` beside another type than `null`. A
 * style writes a boolean as `true` or `false`. Thus the list is those two
 * texts beside the texts of the other types, and not an open string. An
 * `enum` or a `const` gives a finite set, which the comparison reads value
 * by value. */
function splitsBoolean(schema: WireObject): boolean {
  if (values(schema, false)) return false;
  const declared = types(schema, false);
  return declared.includes('boolean') && declared.some((type) => type !== 'boolean' && type !== 'null');
}

/** Tell if an array can hold two JSON values with one text: a string in
 * one position, and a number or a boolean with that spelling in another
 * position. Read each position by its finite values, else by its declared
 * types, through the members of a union. A position with no type can hold
 * each value. The schema after a tuple is one position for each item that
 * the array can hold there. An array with one item has no second value. */
function sharesText(
  schema: WireObject,
  references: References,
  pair: (a: unknown, b: unknown) => unknown,
  read: (value: unknown) => unknown,
): boolean {
  const { prefix, tail, capacity } = arrayItems(schema, references, pair, read);
  const slot = (position: unknown) => {
    const held = { strings: new Set<string>(), others: new Set<string>(), anyString: false, anyNumber: false };
    for (const leaf of leafChoices(position, read)) {
      const listed = values(leaf, false);
      for (const value of listed ?? []) {
        if (typeof value === 'string') held.strings.add(value);
        else if (typeof value === 'number' || typeof value === 'boolean') held.others.add(String(value));
      }
      if (listed) continue;
      const declared = types(leaf, false);
      if (allowsType(declared, 'string')) held.anyString = true;
      if (allowsType(declared, 'number') || allowsType(declared, 'integer')) held.anyNumber = true;
      if (allowsType(declared, 'boolean')) ['true', 'false'].forEach((text) => held.others.add(text));
    }
    return held;
  };
  const slots = prefix.slice(0, capacity).map(slot);
  // Two items after the tuple have the same schema.
  for (let after = capacity - prefix.length; after > 0 && slots.length < prefix.length + 2; after--) {
    slots.push(slot(tail));
  }
  // A number has one text: the string must be that text exactly.
  const numeric = (text: string) => text !== '' && Number.isFinite(Number(text)) && String(Number(text)) === text;
  return slots.some((text, i) =>
    slots.some((other, k) => {
      if (i === k) return false;
      if (text.anyString) return other.anyNumber || other.others.size > 0;
      return [...text.strings].some((value) => other.others.has(value) || (other.anyNumber && numeric(value)));
    }),
  );
}

// A rule can read the JSON value beside it: `not` and `if` read the value
// of their own schema, and `contains` and `dependentSchemas` read the
// members of an array or of an object. An `enum` or a `const` that lists
// arrays or objects reads the members too. A boolean is not its text for
// such a rule. Thus the same rule in the two documents does not accept the
// same values after a change of the type that it reads.
const VALUE_RULES = ['not', 'if'] as const;
const MEMBER_RULES = [...VALUE_RULES, 'contains', 'dependentSchemas'] as const;
function hasRule(schema: WireObject, keys: readonly (typeof MEMBER_RULES)[number][]): boolean {
  return [schema, ...(extraRules(schema) ?? [])].some((rule) => keys.some((key) => rule[key] !== undefined));
}
function readsMembers(schema: WireObject): boolean {
  if (values(schema, false)?.some((value) => value !== null && typeof value === 'object')) return true;
  return hasRule(schema, MEMBER_RULES);
}
// A schema for the members reads their JSON types too. An array or an
// object in an `enum` or a `const` is a value of the schema only when its
// members pass those rules. `[1, "1"]` and `["1", "1"]` have one text, but
// `items: { type: 'string' }` accepts the second array only.
const MEMBER_SCHEMAS = [
  'items',
  'prefixItems',
  'unevaluatedItems',
  'properties',
  'additionalProperties',
  'patternProperties',
  'unevaluatedProperties',
];
function typesMembers(schema: WireObject): boolean {
  if (hasRule(schema, MEMBER_RULES) || MEMBER_SCHEMAS.some((key) => schema[key] !== undefined)) return true;
  return extraRules(schema)?.some((rule) => rule.unevaluatedProperties !== undefined) === true;
}

export function clientWrites(side: SchemaSide): boolean {
  return side === 'request' || side === 'reply';
}

// The comparison of unions beside an `unevaluatedItems` rule: `use` asks
// for the comparison by combination of branches, and `refused` tells that
// a schema of the pair did not permit it.
interface Combinations {
  use: boolean;
  refused: boolean;
}

function references(doc: WireObject): References {
  return { lookup: (ref) => pointer(doc, ref), siblings: String(doc.openapi).startsWith('3.1') };
}

/**
 * Check the declared values a sender can produce against what a reader
 * accepts. For a compatible change, the reverse check distinguishes the
 * same shape from an additive change. It also counts optional fields and
 * defaults that differ without affecting which values are accepted.
 */
function inclusion(
  sender: WireObject,
  sent: unknown,
  receiver: WireObject,
  read: unknown,
  side: SchemaSide,
  parameter: ParameterMode,
  checkReverse: boolean,
  combinations: Combinations,
): boolean {
  const response = side === 'response' || side === 'payload';
  const style = typeof parameter === 'object' ? parameter.style : undefined;
  // The style examples give the empty text to a null parameter value in
  // the primitive styles. No style gives a text to a null item or to a
  // null property value, so null keeps its JSON type there.
  const emptyStyle =
    style === undefined || style === 'form' || style === 'simple' || style === 'label' || style === 'matrix';
  const emptyNullAt = (spelled: number) => spelled === SPELLED_LEVELS && emptyStyle;

  // A default follows the rule of the schema that declares it. Request
  // bodies and parameters with JSON content retain JSON types.
  function wireDefault(schema: WireObject, spelled: number) {
    return spelled ? { default: httpText(schema.default, spelled, emptyNullAt(spelled)) } : schema;
  }

  // A default replaces a request value only when the caller omits that
  // value. A caller cannot omit an array item or a map value: the request
  // holds it only when the caller sends it. A caller can omit a named
  // field or a tuple slot, unless both versions require it.
  const alwaysSent = (required: boolean) => side === 'request' && required;

  // A required request value always arrives, whichever branch matches.
  // The same reference can also occur in an optional field, where its
  // default matters. Cache these comparisons separately, including cycles.
  // The same reference can also occur at two levels of a parameter, where
  // one level has an HTTP text and the other level has JSON types. Thus
  // each level has its own caches too.
  const cache = () => ({
    active: new Map<unknown, Set<unknown>>(),
    completed: new Map<unknown, Map<unknown, boolean>>(),
  });
  const caches = Array.from({ length: SPELLED_LEVELS + 1 }, () => ({ ordinary: cache(), required: cache() }));
  let cycles = 0;
  const pair = internConjunctions();
  const fromSender = declarations(sender);
  const byReceiver = declarations(receiver);
  const senderReferences = references(sender);
  const receiverReferences = references(receiver);
  let inexact: boolean | undefined;
  function includes(left: unknown, right: unknown, spelled = 0, supplied = false): boolean {
    const { active, completed } = caches[spelled][supplied ? 'required' : 'ordinary'];
    const cached = !spelled ? completed.get(left)?.get(right) : undefined;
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
      // A new value can break the declared response even when the SDK
      // only reads a string. On the reverse check, diffEnums already
      // reports a removed component value as breaking (#762, #986).
      const ref = object(left).$ref;
      const namedEnum =
        checkReverse &&
        side === 'string-response' &&
        componentKey(ref) !== undefined &&
        ref === object(right).$ref &&
        object(left).enum === undefined &&
        object(right).enum === undefined &&
        Array.isArray(object(a).enum) &&
        Array.isArray(object(b).enum);
      // Check the dispatch table independently. A receiver must be able
      // to decode each sender tag using a compatible child. The parent
      // remains an ordinary object, with no union validation imposed.
      if (object(a).discriminator || object(b).discriminator) {
        const from = dispatchTables(sender, left);
        const to = dispatchTables(receiver, right);
        if (!compatibleDispatch(from, to, (x, y) => includes(x, y, spelled, supplied))) return false;
      }
      const result = compare(object(a), object(b), spelled, namedEnum, supplied);
      if (!spelled && previousCycles === cycles) {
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
  // One place decides if the items and the property values of a pair
  // compare by their text. A rule that reads their values reads JSON
  // values. `uniqueItems` compares JSON values too: `1` and `"1"` are two
  // items and one text. A receiver with that rule can refuse the text two
  // times. Thus the items keep their JSON types when the sender can write
  // two values with one text in one array. A sender with one text for each
  // value writes each text one time only, and the text comparison is exact.
  function membersAsText(a: WireObject, b: WireObject): boolean {
    if (readsMembers(a) || readsMembers(b)) return false;
    return b.uniqueItems !== true || !sharesText(a, senderReferences, pair, fromSender);
  }
  function visible(schema: WireObject, resolveField: (value: unknown) => unknown) {
    const flag = side === 'request' || side === 'payload' ? 'readOnly' : 'writeOnly';
    const hidden = new Set<string>();
    const properties = { ...object(schema.properties) };
    for (const [name, field] of Object.entries(properties)) {
      if (object(resolveField(field))[flag] === true) {
        delete properties[name];
        hidden.add(name);
      } else if (schema.patternProperties) {
        // Being named exempts a key from a local catch-all, but every
        // matching pattern still constrains the value at that key.
        properties[name] = matchingPatterns(schema, name).rules.reduce(pair, field);
      }
    }
    const required = Array.isArray(schema.required) ? schema.required.filter((key) => !hidden.has(key)) : [];
    return { properties, required, hidden };
  }
  // The second schema is a branch of the receiver. To compare two branches
  // of one sending union, give the reader of the sender as `other`.
  function disjoint(x: unknown, y: unknown, spelled: number, objectsOnly: boolean, other = byReceiver): boolean {
    const left = fromSender(x);
    const right = other(y);
    if (left === false || right === false) return true;
    const a = object(left);
    const b = object(right);
    if (excludes(a, b, spelled, objectsOnly, other)) return true;
    if (!a.oneOf && !a.anyOf && !b.oneOf && !b.anyOf) return false;
    // Dropping the wrapper's constraints can only widen a member. If
    // every pair of leaves still excludes each other, so do the unions.
    const targets = leafChoices(y, other);
    return leafChoices(x, fromSender).every((v) => targets.every((w) => excludes(v, w, spelled, objectsOnly, other)));
  }
  function excludes(a: WireObject, b: WireObject, spelled: number, objectsOnly: boolean, other = byReceiver): boolean {
    if (distinctValues(a, b, spelled)) return true;
    const original = visible(a, fromSender);
    const target = visible(b, other);
    // Required keys only distinguish objects. Nullable alternatives, for
    // example, can still share null even when their keys are exclusive.
    const objectOnly = (schema: WireObject) => {
      const declared = types(schema, false);
      if (declared.length === 1 && declared[0] === 'object') return true;
      return values(schema, false)?.every((value) => valueType(value) === 'object') ?? false;
    };
    if (!objectsOnly && !objectOnly(a) && !objectOnly(b)) return false;
    if (forbidsRequired(a, target.required) || forbidsRequired(b, original.required)) return true;
    return original.required.some(
      (key) =>
        typeof key === 'string' &&
        target.required.includes(key) &&
        Object.hasOwn(original.properties, key) &&
        Object.hasOwn(target.properties, key) &&
        leafChoices(original.properties[key], fromSender).every((v) =>
          leafChoices(target.properties[key], other).every((w) => distinctValues(v, w, memberLevels(spelled))),
        ),
    );
  }
  // Give the groups of the unions of the two schemas. Each group of the
  // receiver must take the values of one group of the sender.
  function unionGroups(a: WireObject, b: WireObject) {
    // An `unevaluatedItems` rule reads the branch that each union beside it
    // selects. Such unions are not independent groups.
    let nested = combinations.use ? nestedUnions(a, senderReferences, b, receiverReferences) : undefined;
    // The branches of a nested `oneOf` hold the members of the other unions.
    // Beside `unevaluatedProperties`, the check that one member alone takes
    // an object reads those members too. Only arrays are safe from it.
    const arrays = (schema: WireObject) => equal(types(schema, false), ['array']);
    if (nested && (evaluatesRemainder(a) || evaluatesRemainder(b)) && !(arrays(a) && arrays(b))) nested = false;
    // The comparison does not read each value of such a sender (see `readsMixedMembers`).
    if (nested === false || (combinations.use && readsMixedMembers(a, senderReferences))) combinations.refused = true;
    return nested || [unionConjuncts(a), unionConjuncts(b)];
  }
  function compare(a: WireObject, b: WireObject, spelled: number, namedEnum: boolean, supplied: boolean): boolean {
    // A reference the bundle could not resolve cannot safely stand for
    // the empty schema. Two references with the same spelling still pair.
    if (a.$ref !== b.$ref) return false;
    const [groupsA, groupsB] = unionGroups(a, b);
    if (groupsA || groupsB) {
      return (groupsB ?? [b]).every((target) =>
        (groupsA ?? [a]).some((source) => compare(source, target, spelled, namedEnum, supplied)),
      );
    }
    // A union member is the same value as the union. An item, a property
    // value and a map value are one level below it. They keep their JSON
    // types where their text is not exact.
    const url = spelled > 0;
    const lower = memberLevels(spelled);
    const below = lower && membersAsText(a, b) ? lower : 0;
    // An array or an object in an `enum` or a `const` reads by the text of
    // its members only when no rule reads the JSON types of those members.
    const listed = lower && (typesMembers(a) || typesMembers(b)) ? lower : spelled;
    const emptyNull = emptyNullAt(spelled);
    const branchesA = branches(sender, a, fromSender);
    const branchesB = branches(receiver, b, byReceiver);
    if (Array.isArray(branchesA) || Array.isArray(branchesB)) {
      const from = branchesA ?? sentTypes(a);
      const to = branchesB ?? [{ schema: b }];
      if (Array.isArray(a.anyOf) && (from.length === 2 || from.length === 3) && to.length <= 2) {
        const alternatives = from.map((branch) => enumShape(fromSender(branch.schema), response || supplied));
        const targets = to.map((branch) => enumShape(byReceiver(branch.schema), response || supplied));
        if (opensEnum(alternatives, targets)) return true;
      }
      // When both unions dispatch, an untagged alternative (such as null)
      // must not stand in for a lost tag on an otherwise identical branch.
      const dispatch = branchesA && branchesB && a.discriminator && b.discriminator;
      const targets = to.map((branch) => (dispatch ? branch.schema : branchSchema(branch)));
      const objectsOnly = oneOfRequiresObject(a, fromSender);
      let unchanged: boolean | undefined;
      const received = (branch: Branch) => {
        const x = dispatch ? branch.schema : branchSchema(branch);
        const match = targets.findIndex(
          (y, i) =>
            (!dispatch || (branch.property === to[i].property && branch.value === to[i].value)) &&
            includes(x, y, spelled, supplied),
        );
        if (match < 0) return false;
        // Dispatch chooses a branch, but oneOf must still match exactly
        // one declaration. Aliases are extra names for a single member.
        if (!Array.isArray(b.oneOf)) return true;
        const index = to[match].aliasOf ?? match;
        if (index >= b.oneOf.length) return true; // Synthetic nullable alternative.
        if (targets.slice(0, b.oneOf.length).every((y, i) => i === index || disjoint(x, y, spelled, objectsOnly)))
          return true;
        // Read each member as `branches` gives it, with the rules beside
        // the union.
        return (unchanged ??= sameAlternatives(sender, a, receiver, b, (union) => {
          const [variants, reader] = union === a ? [from, fromSender] : [to, byReceiver];
          const members = Array.isArray(union.oneOf) ? union.oneOf.length : 0;
          return variants.slice(0, members).map((variant) => acceptsNull(variant.schema, reader));
        }));
      };
      if (!branchesA || !branchesB) return from.every(received);
      // A union member may itself send several types. Let each type
      // find its own receiver, preserving the original dispatch tag and
      // retaining reference identity for members that need no split.
      const typed = (branch: Branch, member: WireObject) => {
        const parts = sentTypes(member, branch.schema);
        return parts.length === 1 ? received(branch) : parts.every(({ schema }) => received({ ...branch, schema }));
      };
      const keyword = Array.isArray(a.oneOf) ? 'oneOf' : 'anyOf';
      const replaced = new Set<unknown>();
      // Tell if a source accepts no value: a schema that is false, an
      // object that requires a name it cannot have, or a union of such
      // sources. Each receiver includes that source, and the first one has
      // it. The verdict for a receiving oneOf then changes with the order
      // of its members.
      const vacant = (value: unknown): boolean => {
        const schema = fromSender(value);
        if (schema === false) return true;
        const source = object(schema);
        const names = Array.isArray(source.required) ? source.required : [];
        const fields = object(source.properties);
        // A closed object does not declare the name, or the field is false.
        if (forbidsRequired(source, names)) return true;
        if (names.some((name) => Object.hasOwn(fields, String(name)) && fromSender(fields[String(name)]) === false))
          return true;
        const own = branches(sender, source, fromSender);
        return !!own && own.every((branch) => vacant(branchSchema(branch)));
      };
      // List the members that a nested union sends, through each union with
      // the keyword of the parent below it. A union is the same set of values
      // as its members only when it is a member list and no more. A rule
      // beside the list, the nullable flag and a discriminator each change
      // what a member sends. An annotation beside the list is not a rule.
      // Give no list when one part of the union is not such a union.
      const ownMembers = (union: WireObject): unknown[] | undefined => {
        const members = union[keyword];
        const alone = Reflect.ownKeys(union).every(
          (key) => key === keyword || (typeof key === 'string' && isDocumentationKeyword(key)),
        );
        if (!Array.isArray(members) || !alone) return undefined;
        // Two members can name one union. Its members are sources already.
        if (replaced.has(members)) return [];
        replaced.add(members);
        // A oneOf is the union of its members only when no value matches
        // two of them. The comparison must show that.
        const exclusive = (x: unknown, i: number) =>
          members.slice(i + 1).every((y) => disjoint(x, y, spelled, false, fromSender));
        if (keyword === 'oneOf' && !members.every(exclusive)) return undefined;
        const leaves: unknown[] = [];
        for (const member of members) {
          const schema = object(fromSender(member));
          const below = schema.anyOf || schema.oneOf ? ownMembers(schema) : vacant(member) ? undefined : [member];
          if (!below) return undefined;
          for (const leaf of below) leaves.push(leaf);
        }
        return leaves;
      };
      return from.every((branch) => {
        const member = object(fromSender(branch.schema));
        if (!member.anyOf && !member.oneOf) return typed(branch, member);
        // Compare the member as one declaration first. That is the
        // comparison from before this rule, and its result stays.
        if (received(branch)) return true;
        // A member that is a union with the keyword of its parent sends the
        // values of its own members (#1062). Give each of them its own
        // receiver, as when the parent lists them itself. A tag of the
        // parent selects one receiver for the member, so the member stays.
        if (a.discriminator !== undefined) return false;
        // The spellings of a parameter are text. A string, a number and a
        // boolean share spellings there, and the comparison of a union is
        // not exact for them. Keep the member.
        if (url) return false;
        // Keep the member when the comparison of a union is not exact
        // somewhere in the two schemas. The members would make one more
        // comparison pass, and a verdict that is not correct for another
        // part of the schemas would then be the verdict of the whole.
        inexact ??= inexactUnions(sender, sent, fromSender) || inexactUnions(receiver, read, byReceiver);
        if (inexact) return false;
        // With one more comparison that passes, a source that accepts no
        // value would make the verdict change with the order of the
        // receivers. Keep the member when the union sends such a source.
        if (from.some((other) => vacant(branchSchema(other)))) return false;
        const leaves = ownMembers(member);
        return !!leaves && leaves.every((schema) => typed({ schema }, object(fromSender(schema))));
      });
    }
    if (url) {
      // The OpenAPI style examples give null an empty value for the
      // primitive styles. Check it separately from an open string or
      // number so that a receiver must accept the empty spelling too.
      const declared = types(a, false);
      if (emptyNull && !values(a, false) && declared.includes('null') && declared.some((type) => type !== 'null')) {
        return sentTypes(a).every(({ schema }) => includes(schema, b, spelled, supplied));
      }
      // A type list with `boolean` beside another type is not an open
      // string. Compare each type of the sender alone, then each type of
      // the receiver alone, as the `anyOf` spelling of the list does. The
      // rule applies at each level that has a text: the parameter value,
      // an item and a property value.
      if (splitsBoolean(a) || splitsBoolean(b)) {
        const finite = values(a, false);
        const parts = finite ? [] : sentTypes(a);
        // Each part must hold fewer types than the sender, or the split has
        // no end. `number` includes `integer`: the `number` part of a list
        // with the two types is that list again. Such a sender is one part.
        const fewer = types(a, false).length;
        const divides = parts.length > 1 && parts.every(({ schema }) => types(object(schema), false).length < fewer);
        if (divides) return parts.every(({ schema }) => includes(schema, b, spelled, supplied));
        if (splitsBoolean(b)) {
          const accepts = (source: unknown) =>
            sentTypes(b).some(({ schema }) => includes(source, schema, spelled, supplied));
          if (!finite) return accepts(a);
          // Two values of the sender with one text are one text on the
          // wire. One value for each text must have a receiver. A null
          // parameter value can have the empty text of the empty string.
          // A listed array has the text of its members at the level that
          // the comparison of the listed values uses.
          const texts = new Map<string, unknown[]>();
          for (const value of finite) {
            const text = JSON.stringify(httpText(value, listed, emptyNull));
            texts.set(text, [...(texts.get(text) ?? []), value]);
          }
          const { const: _one, ...rest } = a;
          return [...texts.values()].every((group) => group.some((value) => accepts({ ...rest, enum: [value] })));
        }
      }
      const [source, target] = [a, b];
      a = finiteParameter(a, emptyNull, fromSender);
      b = finiteParameter(b, emptyNull, byReceiver, values(a, true));
      // The lines above apply a `not` to a finite set of JSON values only,
      // and they apply no `if`. A rule that stays reads JSON values. When
      // the two schemas keep such a rule, the comparison of the limits
      // reads the two rules as keywords, and that is correct for equal
      // JSON types only. Thus that pair keeps its JSON types, at each level
      // that has a text. A rule of the sender alone can only remove texts.
      // A rule of the receiver alone is a limit that the sender does not
      // have. The text comparison is correct for the two.
      if (hasRule(a, VALUE_RULES) && hasRule(b, VALUE_RULES)) return compare(source, target, 0, namedEnum, supplied);
      // A string pattern never constrained a JSON null. If only the
      // sender can use null, its empty spelling must pass the receiver's
      // remaining patterns independently, even when those patterns match.
      if (
        nullSpelling in a &&
        !(nullSpelling in b) &&
        assertedPatterns(b).some((pattern) => matchesName(pattern, '') !== true)
      )
        return false;
    }
    if (!acceptsValues(a, b, listed, namedEnum)) return false;
    const applicable = applicableTypes(a);
    const received = url ? parameterTypes(a, b, applicable) : applicable;
    if (received.number && !retainsMultiples(applicable.number ? a : {}, b)) return false;
    if (received.string) {
      const imposed = applicable.string ? assertedPatterns(a) : [];
      if (assertedPatterns(b).some((pattern) => !imposed.includes(pattern))) return false;
    }
    // Defaults sent by the API describe responses and inbound payloads.
    // The SDK still reports changes to a declared string response schema.
    if (
      !supplied &&
      (side === 'request' || (checkReverse && !response)) &&
      defaultShift(wireDefault(a, spelled), wireDefault(b, spelled))
    )
      return false;
    if (b.format && a.format !== b.format) return false;
    if (applicable.object) {
      a = localCatchAll(a);
      b = localCatchAll(b);
    }
    const compareClosures = evaluatesRemainder(a) || evaluatesRemainder(b);
    if (
      constraintsTightened(
        limits(a, sender, applicable, compareClosures),
        limits(b, receiver, received, compareClosures),
      )
    )
      return false;
    if (applicable.array) {
      const left = arrayItems(a, senderReferences, pair, fromSender);
      const right = arrayItems(b, receiverReferences, pair, byReceiver);
      if (left.capacity > right.capacity) return false;
      const end = Math.max(left.prefix.length, right.prefix.length);
      // An array shorter than the tuple leaves a slot empty. minItems
      // makes a slot required, as the required list does for a field.
      const filled = Math.min(...[a, b].map(({ minItems }) => (typeof minItems === 'number' ? minItems : 0)));
      for (let i = 0; i < Math.min(end, left.capacity); i++) {
        if (!includes(left.prefix[i] ?? left.tail, right.prefix[i] ?? right.tail, below, alwaysSent(i < filled)))
          return false;
      }
      if (end < left.capacity && !includes(left.tail, right.tail, below, alwaysSent(true))) return false;
    }
    if (!applicable.object) return true;
    const { properties: ap, required: requiredA, hidden: hiddenA } = visible(a, fromSender);
    const { properties: bp, required: requiredB, hidden } = visible(b, byReceiver);
    if (requiredB.some((key) => !requiredA.includes(key))) return false;
    // A formerly writable field marked read-only can no longer be sent.
    if (side === 'request' && Object.keys(ap).some((key) => hidden.has(key))) return false;

    // Losing even an optional field takes away a value clients could
    // read. A writer may still send a field the receiver stops reading,
    // subject to additionalProperties below.
    if (!clientWrites(side) && Object.keys(bp).some((key) => !Object.hasOwn(ap, key))) return false;
    const sentField = (key: string) => alwaysSent(requiredA.includes(key) && requiredB.includes(key));
    for (const [key, field] of Object.entries(ap)) {
      if (Object.hasOwn(bp, key)) {
        if (!includes(field, bp[key], below, sentField(key))) return false;
      } else {
        const other = unnamedField(b, key, byReceiver, pair);
        if (checkReverse && !other.covered) return false;
        if (!includes(field, other.rule, below, sentField(key))) return false;
      }
    }
    // A matching pattern already constrains a newly named field. The
    // catch-all only applies if no pattern evaluated the name.
    if (clientWrites(side)) {
      for (const [key, field] of Object.entries(bp)) {
        if (Object.hasOwn(ap, key) || hiddenA.has(key)) continue;
        const prior = unnamedField(a, key, fromSender, pair);
        if (checkReverse && !prior.covered) return false;
        if (!includes(prior.rule, field, below, sentField(key))) return false;
      }
    }
    if (!includes(catchAll(a, sender), catchAll(b, receiver), below, alwaysSent(true))) return false;
    const aPatterns = object(a.patternProperties);
    for (const [key, schema] of Object.entries(object(b.patternProperties))) {
      // Both visible fields already include the matching patterns and
      // each member's local catch-all. An exact literal has no other keys.
      const literal = literalPattern(key);
      if (literal?.start && literal.end && Object.hasOwn(ap, literal.text) && Object.hasOwn(bp, literal.text)) continue;
      if (!Object.hasOwn(aPatterns, key)) return false;
      const oldRules = patternRules(a, key, aPatterns[key], pair);
      const newRules = patternRules(b, key, schema, pair);
      if (
        !includes(oldRules.shared, newRules.shared, below, alwaysSent(true)) ||
        !includes(oldRules.remainder, newRules.remainder, below, alwaysSent(true))
      )
        return false;
    }
    // The receiver has no entry for a pattern that only the sender
    // declares. Its catch-alls then apply to those keys, unless one of its
    // own patterns covers them. A named field of the receiver has its
    // comparison above.
    const bPatterns = object(b.patternProperties);
    for (const [key, schema] of Object.entries(aPatterns)) {
      if (Object.hasOwn(bPatterns, key)) continue;
      const literal = literalPattern(key);
      if (literal?.start && literal.end && Object.hasOwn(bp, literal.text)) continue;
      const oldRules = patternRules(a, key, schema, pair);
      const newRules = patternRules(b, key, undefined, pair);
      if (
        !includes(oldRules.shared, newRules.shared, below, alwaysSent(true)) ||
        !includes(oldRules.remainder, newRules.remainder, below, alwaysSent(true))
      )
        return false;
    }
    return true;
  }
  if (typeof parameter === 'object') {
    return includes(sent, read, parameter.content ? 0 : SPELLED_LEVELS, alwaysSent(parameter.required === true));
  }
  return includes(sent, read, parameter ? SPELLED_LEVELS : 0);
}

/**
 * Compare the unions beside an `unevaluatedItems` rule by combination of
 * branches. Where a schema of the pair does not permit that, compare each
 * union alone in the complete pair, as for a schema with no such rule. A
 * sender that the comparison does not read completely is not sound
 * against a receiver that is compared by combination.
 */
function accepted(
  sender: WireObject,
  sent: unknown,
  receiver: WireObject,
  read: unknown,
  side: SchemaSide,
  parameter: ParameterMode,
  checkReverse: boolean,
): boolean {
  const combinations = { use: true, refused: false };
  const result = inclusion(sender, sent, receiver, read, side, parameter, checkReverse, combinations);
  if (!combinations.refused) return result;
  return inclusion(sender, sent, receiver, read, side, parameter, checkReverse, { use: false, refused: false });
}

/**
 * Compare two declared body schemas by direction. The new service receives
 * requests and sends responses. A string response leaves removals from
 * a named enum to the enum diff.
 */
export function schemaVerdict(
  oldDoc: WireObject,
  before: unknown,
  newDoc: WireObject,
  after: unknown,
  side: SchemaSide,
  parameter: ParameterMode = false,
): 'breaking' | 'additive' | undefined {
  const [sender, sent, receiver, read] = clientWrites(side)
    ? [oldDoc, before, newDoc, after]
    : [newDoc, after, oldDoc, before];
  if (!accepted(sender, sent, receiver, read, side, parameter, false)) return 'breaking';
  return accepted(receiver, read, sender, sent, side, parameter, true) ? undefined : 'additive';
}
