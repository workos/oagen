import { isDeepStrictEqual as equal } from 'node:util';
import { formSchemas, type DeclaredSchema } from '../ir/declared-schema.js';
import { isBytesOnlyMediaType, isRawBytesMediaType, parseMediaType } from '../ir/media-type.js';
import type { RequestBodyContent } from '../ir/types.js';
import { assertionShape } from '../utils/schema-shape.js';
import { matchRange, mediaRange, type MediaRange } from './media-ranges.js';
import { formEncodingChanges } from './form-encoding.js';
import { schemaExplodes, styleShift } from './params.js';
import {
  clientWrites,
  declarations,
  object,
  resolve,
  schemaVerdict,
  values,
  type BodySite,
  type WireObject,
} from './wire-schema.js';

export type Side = 'request' | 'response';
export type Verdict = 'breaking' | 'additive' | undefined;

interface Representation extends MediaRange {
  mediaType: string;
  charset?: string;
  encoding?: RequestBodyContent['encoding'];
  form?: DeclaredSchema;
  media: WireObject;
}

function representations(content: unknown, entries?: RequestBodyContent[]): Representation[] {
  return Object.entries(object(content)).map(([name, media]) => {
    const entry = entries?.find((candidate) => candidate.contentType === name);
    return {
      mediaType: name,
      charset: parseMediaType(name)
        .parameters.find((param) => param.name === 'charset')
        ?.value.toLowerCase(),
      encoding: entry?.encoding,
      form: entry && formSchemas.get(entry),
      ...mediaRange(name),
      media: object(media),
    };
  });
}

function bestMatch(reader: Representation[], item: Representation): Representation | undefined {
  let best: Representation | undefined;
  let score = -1;
  for (const entry of reader) {
    // Prefer the original spelling if several keys normalize to the same
    // type. Charset distinguishes declarations but not fallback ranges.
    if (entry.mediaType === item.mediaType) return entry;
    const sameType =
      entry.essence === item.essence && entry.charset === item.charset && equal(entry.parameters, item.parameters);
    const rank = sameType ? 3 : matchRange(entry, item);
    if (rank < 0 || rank < score) continue;
    if (rank === score && best) {
      const extra = entry.parameters.length - best.parameters.length;
      if (extra < 0 || (extra === 0 && entry.mediaType > best.mediaType)) continue;
    }
    score = rank;
    best = entry;
  }
  return best;
}

// Keep the original keys for pointers while pairing annotations by the
// same effective representations as the HTTP compatibility check.
export function* pairedMediaTypes(oldContent: unknown, newContent: unknown) {
  const before = representations(oldContent);
  const after = representations(newContent);
  const declares = (side: Representation[], key: string) => side.some((entry) => entry.mediaType === key);
  const seen = new Set<string>();
  for (const item of [...before, ...after]) {
    const left = bestMatch(before, item);
    const right = bestMatch(after, item);
    if (!left || !right) continue;
    // A key with the same spelling on the two sides is its own
    // counterpart. A second key beside it is an addition or a removal, and
    // an edit must not point at the declaration that did not change.
    if (left.mediaType !== right.mediaType && (declares(after, left.mediaType) || declares(before, right.mediaType)))
      continue;
    const key = JSON.stringify([left.mediaType, right.mediaType]);
    if (seen.has(key)) continue;
    seen.add(key);
    yield [left, right] as const;
  }
}

// OpenAPI 3.0 uses the string format to describe base64-encoded bytes.
function binaryDeclaration(document: WireObject, resolved: unknown) {
  const { format } = object(resolved);
  if (String(document.openapi).startsWith('3.0.') && (format === 'byte' || format === 'base64')) {
    const encoded: WireObject = { ...object(resolved), contentEncoding: 'base64' };
    delete encoded.format;
    return encoded;
  }
  return resolved;
}

/** Whether a declaration accepts no value but `null`: each of its types
 * is `null`, or each value that it lists is `null`. */
function acceptsOnlyNull(resolved: unknown): boolean {
  const schema = object(resolved);
  const allowed =
    values(schema, false)?.map((value) => (value === null ? 'null' : typeof value)) ??
    [schema.type].flat().filter((type) => type !== undefined);
  return allowed.length > 0 && allowed.every((type) => type === 'null');
}

/** Whether a declaration describes a byte string under the raw bytes
 * reading: its one type is `string`, with or without `null`, or it has no
 * type and lists only strings, with or without `null`. A declaration that
 * accepts only `null` is not a byte string. */
function isByteString(resolved: unknown): boolean {
  const schema = object(resolved);
  if (acceptsOnlyNull(schema)) return false;
  const declared = [schema.type].flat().filter((type) => type !== undefined);
  if (declared.length) {
    return declared.includes('string') && declared.every((type) => type === 'string' || type === 'null');
  }
  const listed = values(schema, false);
  return !!listed?.length && listed.every((value) => value === null || typeof value === 'string');
}

/** The spellings of the null marker on a byte string: the OpenAPI 3.0
 * flag, `null` in the `type` list and `null` in the listed values. The
 * result is `undefined` for a byte string without a marker, and for a
 * declaration that is not a byte string. */
function nullMarker(resolved: unknown): string | undefined {
  const schema = object(resolved);
  if (!isByteString(schema)) return undefined;
  const spellings = [
    schema.nullable === true && 'nullable',
    [schema.type].flat().includes('null') && 'type',
    Array.isArray(schema.enum) && schema.enum.includes(null) && 'enum',
  ].filter(Boolean);
  return spellings.length ? spellings.join(' ') : undefined;
}

/** Take the null marker off a byte string. `null` cannot travel as raw
 * bytes, so the marker says nothing about a raw bytes body. The function
 * gives back the same object for a declaration without a marker. */
function withoutNullMarker(resolved: unknown): unknown {
  if (nullMarker(resolved) === undefined) return resolved;
  const schema = { ...object(resolved) };
  if (schema.type !== undefined) schema.type = 'string';
  delete schema.nullable;
  if (Array.isArray(schema.enum)) schema.enum = schema.enum.filter((value) => value !== null);
  return schema;
}

/** OpenAPI 3.1 allows a binary body to omit its schema. The media
 * type comes from the content key. Keep restrictions on the bytes and
 * normalize only the outer declaration, never nested string fields.
 * `bodySchemaVerdict` applies this under each media type whose body is
 * raw bytes (`isRawBytesMediaType`). The function gives back the same
 * object for a declaration that it does not rewrite. The null marker
 * stays here: `withoutNullMarker` takes it off. */
function binarySchema(resolved: unknown) {
  if (resolved === false) return false;
  const schema = { ...object(resolved) };
  let rewritten = 'contentMediaType' in schema;
  delete schema.contentMediaType;
  if (schema.format === 'binary') {
    delete schema.format;
    rewritten = true;
  }
  if (schema.type === undefined) {
    const keys = Object.keys(object(assertionShape(schema)));
    if (keys.every((key) => ['minLength', 'maxLength', 'pattern', 'contentEncoding', 'nullable'].includes(key))) {
      schema.type = 'string';
      rewritten = true;
    }
  }
  return rewritten ? schema : resolved;
}

type Resolver = ReturnType<typeof declarations>;

// No document nests this many unions of one member. The limit is a second
// guard after the check for a member that comes back.
const soleMemberLimit = 16;

/** How `soleMember` read a declaration. `union` says that the reading went
 * through a union. `nullMember` says that it left out a member that
 * accepts only `null`. */
interface Reading {
  declared: unknown;
  union: boolean;
  nullMember: boolean;
}

/** Read a union with one member as that member, with the keywords beside
 * it. `oneOf: [X]` and `anyOf: [X]` accept the values of `X`, so each rule
 * for raw bytes must see `X`. A member that accepts only `null` is no
 * alternative of a raw bytes body, so `oneOf: [X, { type: 'null' }]` reads
 * as `X` too. `oneOf: [false, { type: 'null' }]` accepts only `null`, and
 * it stays a union. The loop stops at a member that comes back: that is a
 * union that refers to itself. */
function soleMember(read: Resolver, schema: unknown): Reading {
  let resolved = read(schema);
  let union = false;
  let nullMember = false;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < soleMemberLimit; depth++) {
    const current = object(resolved);
    const unions: string[] = [];
    const members: unknown[] = [];
    let leftOut = false;
    for (const key of ['oneOf', 'anyOf']) {
      const list: unknown = current[key];
      if (!Array.isArray(list)) continue;
      const others = list.length > 1 ? list.filter((member) => !acceptsOnlyNull(read(member))) : list;
      if (others.length !== 1) continue;
      // A union of `false` and of a null member accepts only `null`.
      if (others.length < list.length && read(others[0]) === false) continue;
      unions.push(key);
      members.push(others[0]);
      if (others.length < list.length) leftOut = true;
    }
    if (!members.length || members.some((member) => seen.has(member))) break;
    const rest: WireObject = { ...current };
    for (const key of unions) delete rest[key];
    for (const member of members) seen.add(member);
    union = true;
    nullMember ||= leftOut;
    resolved = read({ ...rest, allOf: [...(Array.isArray(rest.allOf) ? rest.allOf : []), ...members] });
  }
  return { declared: resolved, union, nullMember };
}

// A value of one of these types is not a byte string. A client must parse
// the body to get it.
const parsedTypes = ['object', 'array', 'number', 'integer', 'boolean'];
// The keywords of an object, of an array and of a number. An untyped
// schema with one of them describes a parsed value.
const parsedKeywords = [
  'properties',
  'patternProperties',
  'additionalProperties',
  'unevaluatedProperties',
  'propertyNames',
  'required',
  'minProperties',
  'maxProperties',
  'dependentRequired',
  'dependentSchemas',
  'discriminator',
  'items',
  'prefixItems',
  'unevaluatedItems',
  'contains',
  'minContains',
  'maxContains',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
];

/** Whether a declaration says that the body is a parsed value and not a
 * byte string: it has a type that is not a string, it is untyped with a
 * keyword or a listed value of such a type, or a member of its `oneOf` or
 * `anyOf` is such a declaration. The null marker says nothing here. */
function declaresParsedValue(read: Resolver, schema: unknown, seen = new Set<unknown>()): boolean {
  const resolved = read(schema);
  if (typeof resolved !== 'object' || resolved === null || seen.has(resolved)) return false;
  seen.add(resolved);
  const declared = object(resolved);
  if (declared.type !== undefined) return [declared.type].flat().some((type) => parsedTypes.includes(String(type)));
  if (parsedKeywords.some((key) => declared[key] !== undefined)) return true;
  const listed = Array.isArray(declared.enum) ? declared.enum : 'const' in declared ? [declared.const] : [];
  if (listed.some((value) => value !== null && typeof value !== 'string')) return true;
  return [declared.oneOf, declared.anyOf].some(
    (members) => Array.isArray(members) && members.some((member) => declaresParsedValue(read, member, seen)),
  );
}

export function bodySchemaVerdict(
  before: DeclaredSchema,
  after: DeclaredSchema,
  essence: string,
  side: BodySite | 'string-response',
  requiredParameter = false,
): Verdict {
  let a = before.schema;
  let b = after.schema;
  // The body of a concrete media type that is not structured is raw bytes,
  // even when the SDK does not type it as a binary string. A range and a
  // structured type (`image/*`, `image/svg+xml`) keep the declared schemas.
  if (isRawBytesMediaType(essence)) {
    const readOld = declarations(before.document);
    const readNew = declarations(after.document);
    const original = soleMember(readOld, a);
    const updated = soleMember(readNew, b);
    // A media type such as `application/cbor` can name a parsed format that
    // no list knows. When one version declares a parsed value there, the
    // document says that the body is not raw bytes. Then compare the
    // declared schemas: an omitted schema permits each value. A media type
    // that can name only bytes (`application/octet-stream`) has no such case.
    const parsed =
      !isBytesOnlyMediaType(essence) &&
      (declaresParsedValue(readOld, original.declared) || declaresParsedValue(readNew, updated.declared));
    if (!parsed) {
      const left = binaryDeclaration(before.document, original.declared);
      const right = binaryDeclaration(after.document, updated.declared);
      // Switching between raw bytes and encoded text changes what the client
      // has to decode, whichever direction the schema comparison runs.
      if (object(left).contentEncoding !== object(right).contentEncoding) return 'breaking';
      const from = binarySchema(left);
      const to = binarySchema(right);
      // When both declarations already describe the same string format,
      // preserve references so the SDK still recognizes named enums.
      const sameFormat =
        object(left).type === 'string' &&
        object(right).type === 'string' &&
        object(left).format === object(right).format &&
        object(left).contentMediaType === object(right).contentMediaType;
      // Preserve them also when the rule for raw bytes rewrites neither
      // declaration. Then an object schema stays as written, so a parent
      // keeps the children that its discriminator selects.
      const untouched = from === left && to === right;
      // `null` cannot travel as raw bytes, so the null marker of a byte
      // string says nothing. The declarations stay as written only when
      // the two have the same marker on the declaration itself. The
      // rewrite always takes off a marker at a union that the reading went
      // through. A declaration that is not a byte string keeps its marker.
      const marked = (reading: Reading, declaration: unknown) =>
        nullMarker(declaration) !== undefined || (reading.nullMember && isByteString(declaration));
      const sameMarker =
        original.union || updated.union
          ? !marked(original, from) && !marked(updated, to)
          : nullMarker(from) === nullMarker(to);
      const asWritten = left === original.declared && right === updated.declared && (sameFormat || untouched);
      if (!asWritten || !sameMarker) {
        a = withoutNullMarker(from);
        b = withoutNullMarker(to);
      }
    }
  }
  return schemaVerdict(
    before.document,
    a,
    after.document,
    b,
    side,
    requiredParameter && { required: true, content: true },
  );
}

/** Compare every content type the caller can send or the service can
 * return, including a range split by a more specific representation. */
export function contentVerdict(
  oldDoc: WireObject,
  oldContent: unknown,
  newDoc: WireObject,
  newContent: unknown,
  side: BodySite,
  oldEntries?: RequestBodyContent[],
  newEntries?: RequestBodyContent[],
  requiredParameter = false,
): Verdict {
  const before = representations(oldContent, oldEntries);
  const after = representations(newContent, newEntries);
  const sending = clientWrites(side) ? before : after;
  const reading = clientWrites(side) ? after : before;
  let changed = false;
  for (const item of [...sending, ...reading]) {
    const sent = bestMatch(sending, item);
    if (!sent) {
      changed = true;
      continue;
    }
    const read = bestMatch(reading, item);
    if (!read) return 'breaking';
    const [a, b] = clientWrites(side) ? [sent, read] : [read, sent];
    if (a.essence !== b.essence || !equal(a.parameters, b.parameters)) changed = true;
    // Compare each pair selected by wire range matching with the resolved
    // form headers and defaults that the SDK comparison uses.
    const encodings = formEncodingChanges(a, b, clientWrites(side) ? 'caller' : 'receiver');
    if (encodings.some((change) => change.classification === 'breaking')) return 'breaking';
    if (encodings.length) changed = true;
    const verdict = bodySchemaVerdict(
      { document: oldDoc, schema: a.media.schema },
      { document: newDoc, schema: b.media.schema },
      item.essence,
      side,
      requiredParameter,
    );
    if (verdict === 'breaking') return verdict;
    if (verdict === 'additive') changed = true;
  }
  return changed ? 'additive' : undefined;
}

/** A parameter or header using content is encoded according to that
 * representation. A schema parameter instead uses the location defaults. */
export function parameterVerdict(
  oldDoc: WireObject,
  oldValue: unknown,
  newDoc: WireObject,
  newValue: unknown,
  side: BodySite,
): Verdict {
  const a = object(resolve(oldDoc, oldValue));
  const b = object(resolve(newDoc, newValue));
  const requiredA = a.required === true,
    requiredB = b.required === true;
  if (clientWrites(side) ? !requiredA && requiredB : requiredA && !requiredB) return 'breaking';
  const supplied = side === 'request' && (a.in === 'path' || (requiredA && requiredB));
  if (Boolean(a.content) !== Boolean(b.content)) return 'breaking';
  const location = a.in === 'query' || a.in === 'cookie' || a.in === 'path' ? a.in : 'header';
  const explodeMatters = (style: string) =>
    schemaExplodes(oldDoc, a.schema, style) || schemaExplodes(newDoc, b.schema, style);
  if (!a.content && styleShift(a, b, location, explodeMatters)) return 'breaking';
  const verdict = a.content
    ? contentVerdict(oldDoc, a.content, newDoc, b.content, side, undefined, undefined, supplied)
    : schemaVerdict(oldDoc, a.schema, newDoc, b.schema, side, {
        style: a.style,
        required: location === 'path' || (requiredA && requiredB),
      });
  return verdict ?? (requiredA !== requiredB ? 'additive' : undefined);
}
