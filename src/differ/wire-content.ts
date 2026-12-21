import { isDeepStrictEqual as equal } from 'node:util';
import type { RequestBodyContent } from '../ir/types.js';
import { mediaTypeEssence, mediaTypeParameters } from '../utils/media-type.js';
import { formEncodingChanges } from './form-encoding.js';
import { styleShift } from './params.js';
import { clientWrites, object, resolve, schemaVerdict, type BodySite, type WireObject } from './wire-schema.js';

export type Side = 'request' | 'response';
export type Verdict = 'breaking' | 'additive' | undefined;

interface Representation {
  mediaType: string;
  encoding?: RequestBodyContent['encoding'];
  essence: string;
  parameters: Array<[string, string]>;
  media: WireObject;
}

function representations(content: unknown, entries?: RequestBodyContent[]): Representation[] {
  return Object.entries(object(content)).map(([name, media]) => ({
    mediaType: name,
    encoding: entries?.find((entry) => entry.contentType === name)?.encoding,
    essence: mediaTypeEssence(name),
    parameters: mediaTypeParameters(name),
    media: object(media),
  }));
}

/** Rank an accepted range against a concrete type or another range.
 * A new more specific declaration can change the schema the reader uses
 * even when the old wildcard is still present. */
function match(read: Representation, sent: Representation): number {
  if (!read.parameters.every(([key, val]) => sent.parameters.some(([k, v]) => k === key && v === val))) return -1;
  if (read.essence === sent.essence) return 2;
  if (read.essence === '*/*') return 0;
  if (read.essence === sent.essence.split('/')[0] + '/*') return 1;
  return -1;
}

function bestMatch(reader: Representation[], item: Representation): Representation | undefined {
  let best: Representation | undefined;
  let score = -1;
  for (const entry of reader) {
    const rank = match(entry, item);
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

/** A parameter or header using content is encoded according to that
 * representation. A schema parameter instead uses the location defaults. */
export function parameterVerdict(
  oldDoc: WireObject,
  oldValue: unknown,
  newDoc: WireObject,
  newValue: unknown,
  side: Side,
): Verdict {
  const a = object(resolve(oldDoc, oldValue));
  const b = object(resolve(newDoc, newValue));
  const requiredA = a.required === true,
    requiredB = b.required === true;
  if (side === 'request' ? !requiredA && requiredB : requiredA && !requiredB) return 'breaking';
  if (Boolean(a.content) !== Boolean(b.content)) return 'breaking';
  const location = a.in === 'query' || a.in === 'cookie' || a.in === 'path' ? a.in : 'header';
  if (!a.content && styleShift(a, b, location)) return 'breaking';
  const verdict = a.content
    ? contentVerdict(oldDoc, a.content, newDoc, b.content, side)
    : schemaVerdict(oldDoc, a.schema, newDoc, b.schema, side, true);
  return verdict ?? (requiredA !== requiredB ? 'additive' : undefined);
}
