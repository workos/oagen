import { splitMediaType } from '../ir/media-type.js';
import { mediaTypeEssence, mediaTypeParameters } from '../utils/media-type.js';

export interface MediaRange {
  essence: string;
  parameters: Array<[string, string]>;
}

export function mediaRange(name: string): MediaRange {
  return { essence: mediaTypeEssence(name), parameters: mediaTypeParameters(name) };
}

/** Rank an accepted range against a concrete type or another range.
 * A new more specific declaration can change the schema the reader uses
 * even when the old wildcard is still present. */
export function matchRange(read: MediaRange, sent: MediaRange): number {
  if (!read.parameters.every(([key, val]) => sent.parameters.some(([k, v]) => k === key && v === val))) return -1;
  if (read.essence === sent.essence) return 2;
  if (read.essence === '*/*') return 0;
  if (read.essence === sent.essence.split('/')[0] + '/*') return 1;
  return -1;
}

/** A multipart field can accept several media ranges with one schema.
 * Redundant entries do not change the set of formats on the wire. */
export function partFormats(from: string, to: string, caller: boolean): 'breaking' | 'additive' | undefined {
  const before = splitMediaType(from, ',').map(mediaRange);
  const after = splitMediaType(to, ',').map(mediaRange);
  const [sender, reader] = caller ? [before, after] : [after, before];
  const covers = (accepted: MediaRange[], offered: MediaRange[]) =>
    offered.every((item) => accepted.some((range) => matchRange(range, item) >= 0));
  if (!covers(reader, sender)) return 'breaking';
  return covers(sender, reader) ? undefined : 'additive';
}
