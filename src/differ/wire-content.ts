import { isDeepStrictEqual as equal } from 'node:util';
import { formSchemas, type DeclaredSchema } from '../ir/declared-schema.js';
import { isRawBytesMediaType, parseMediaType } from '../ir/media-type.js';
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

/** OpenAPI 3.1 allows a binary body to omit its schema. The media
 * type comes from the content key. Keep restrictions on the bytes and
 * normalize only the outer declaration, never nested string fields.
 * `bodySchemaVerdict` applies this under each media type whose body is
 * raw bytes (`isRawBytesMediaType`). The function gives back the same
 * object for a declaration that it does not rewrite. */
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
    if (keys.every((key) => ['minLength', 'maxLength', 'pattern', 'contentEncoding'].includes(key))) {
      schema.type = 'string';
      rewritten = true;
    }
  }
  return rewritten ? schema : resolved;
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
    const original = declarations(before.document)(a);
    const updated = declarations(after.document)(b);
    const left = binaryDeclaration(before.document, original);
    const right = binaryDeclaration(after.document, updated);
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
    // declaration. Then an object schema under `application/cbor` stays as
    // written, so a parent keeps the children that its discriminator selects.
    const untouched = from === left && to === right;
    if (left !== original || right !== updated || !(sameFormat || untouched)) {
      a = from;
      b = to;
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
