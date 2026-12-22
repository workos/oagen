import { isDeepStrictEqual as equal } from 'node:util';
import { formSchemas, type DeclaredSchema } from '../ir/declared-schema.js';
import type { RequestBodyContent } from '../ir/types.js';
import { matchRange, mediaRange, type MediaRange } from './media-ranges.js';
import { formEncodingChanges } from './form-encoding.js';
import { styleShift } from './params.js';
import { clientWrites, object, resolve, schemaVerdict, type BodySite, type WireObject } from './wire-schema.js';

export type Side = 'request' | 'response';
export type Verdict = 'breaking' | 'additive' | undefined;

interface Representation extends MediaRange {
  mediaType: string;
  encoding?: RequestBodyContent['encoding'];
  form?: DeclaredSchema;
  media: WireObject;
}

function representations(content: unknown, entries?: RequestBodyContent[]): Representation[] {
  return Object.entries(object(content)).map(([name, media]) => {
    const entry = entries?.find((candidate) => candidate.contentType === name);
    return {
      mediaType: name,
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
    const rank = matchRange(entry, item);
    if (rank > score || (rank === score && best && entry.parameters.length > best.parameters.length)) {
      score = rank;
      best = entry;
    }
  }
  return best;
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
    const verdict = schemaVerdict(oldDoc, a.media.schema, newDoc, b.media.schema, side);
    if (verdict === 'breaking') return verdict;
    if (verdict === 'additive') changed = true;
  }
  return changed ? 'additive' : undefined;
}

// A required parameter supplies the entire representation. Drop only the
// schema's outer default, preserving its JSON types and nested defaults.
function parameterContent(doc: WireObject, param: WireObject, required: boolean) {
  if (!required) return param.content;
  return Object.fromEntries(
    Object.entries(object(param.content)).map(([media, entry]) => {
      const schema = object(resolve(doc, object(entry).schema));
      if (schema.default === undefined) return [media, entry];
      const supplied = { ...schema };
      delete supplied.default;
      return [media, { ...object(entry), schema: supplied }];
    }),
  );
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
  if (!a.content && styleShift(a, b, location)) return 'breaking';
  const verdict = a.content
    ? contentVerdict(oldDoc, parameterContent(oldDoc, a, supplied), newDoc, parameterContent(newDoc, b, supplied), side)
    : schemaVerdict(oldDoc, a.schema, newDoc, b.schema, side, {
        style: a.style,
        required: location === 'path' || (requiredA && requiredB),
      });
  return verdict ?? (requiredA !== requiredB ? 'additive' : undefined);
}
