import { classifyResponseKey } from '../utils/response-key.js';
import { foldHeaderName } from '../ir/parameter-key.js';
import { contentVerdict, parameterVerdict, type Side } from './wire-content.js';
import { object, resolve, type WireObject } from './wire-schema.js';

interface ResponseChange {
  kind: 'response-added' | 'response-removed' | 'response-body-changed' | 'response-header-changed';
  status: string;
  header?: string;
  classification: 'additive' | 'breaking';
}

export function responseHeaders(response: WireObject) {
  const result = new Map<string, unknown>();
  for (const [name, value] of Object.entries(object(response.headers))) {
    const key = foldHeaderName(name);
    // The content map alone declares Content-Type.
    if (key !== 'content-type') result.set(key, value);
  }
  return result;
}

/** Each explicit code shadows its range, which in turn shadows default. */
function responses(doc: WireObject, value: unknown) {
  const entries = new Map<string, WireObject>();
  for (const [key, raw] of Object.entries(object(value))) {
    const status = classifyResponseKey(key);
    if (status.kind === 'extension' || status.kind === 'unrecognized') continue;
    entries.set(status.kind === 'range' ? status.range : key, object(resolve(doc, raw)));
  }
  return entries;
}

function effective(entries: Map<string, WireObject>, status: string) {
  return entries.get(status) ?? entries.get(status[0] + 'XX') ?? entries.get('default');
}

/** Compare the response of one status with the response that the reader
 * of that status expects. */
function pairChanges(
  status: string,
  oldDoc: WireObject,
  a: WireObject,
  newDoc: WireObject,
  b: WireObject,
  site: 'reply' | 'response',
) {
  const changes: ResponseChange[] = [];
  const lostBody = Object.keys(object(a.content)).length > 0 && Object.keys(object(b.content)).length === 0;
  const body = lostBody ? 'breaking' : contentVerdict(oldDoc, a.content, newDoc, b.content, site);
  if (body) changes.push({ kind: 'response-body-changed', status, classification: body });

  for (const change of responseHeaderChanges(oldDoc, a, newDoc, b, site)) {
    changes.push({ kind: 'response-header-changed', status, ...change });
  }
  return changes;
}

/** Classify a status that only one document covers. The Responses Object
 * does not have to list every status code. RFC 9110 section 15 tells a
 * client to read an unrecognized status code as the x00 code of its class.
 * Thus a client of the old document can read a new 4xx or 5xx status. */
function uncovered(
  status: string,
  oldDoc: WireObject,
  before: Map<string, WireObject>,
  newDoc: WireObject,
  added: WireObject | undefined,
  side: Side,
): ResponseChange['classification'] {
  // For acknowledgements, the client benefits from more accepted codes.
  if (side === 'request') return added ? 'additive' : 'breaking';
  // A 1xx, 2xx or 3xx status and a `default` response stay a break.
  if (!/^[45]/.test(status)) return 'breaking';
  // A client can keep handling an error the server no longer sends.
  if (!added) return 'additive';
  // The handler of a listed x00 response reads the new status. A body or
  // a header that this handler cannot read breaks the client.
  const handler = before.get(status[0] + '00');
  const unreadable =
    handler &&
    pairChanges(status, oldDoc, handler, newDoc, added, 'response').some(
      (change) => change.classification === 'breaking',
    );
  return unreadable ? 'breaking' : 'additive';
}

/** Compare the responses an operation can return. On webhook and callback
 * operations the client sends the acknowledgement, so the sides reverse. */
export function responseChanges(
  oldDoc: WireObject,
  oldResponses: unknown,
  newDoc: WireObject,
  newResponses: unknown,
  side: Side,
): ResponseChange[] {
  const before = responses(oldDoc, oldResponses);
  const after = responses(newDoc, newResponses);
  const changes: ResponseChange[] = [];
  const site = side === 'request' ? 'reply' : 'response';
  for (const status of new Set([...before.keys(), ...after.keys()])) {
    const a = effective(before, status);
    const b = effective(after, status);
    if (a && b) {
      changes.push(...pairChanges(status, oldDoc, a, newDoc, b, site));
      continue;
    }
    changes.push({
      kind: b ? 'response-added' : 'response-removed',
      status,
      classification: uncovered(status, oldDoc, before, newDoc, b, side),
    });
  }
  return changes;
}

/** The handler writes a reply header. An ordinary response header goes
 * the other way, so a newly required header only breaks the handler. */
export function responseHeaderChanges(
  oldDoc: WireObject,
  a: WireObject,
  newDoc: WireObject,
  b: WireObject,
  site: 'reply' | 'response',
) {
  const changes: { header: string; classification: ResponseChange['classification'] }[] = [];
  const oldHeaders = responseHeaders(a);
  const newHeaders = responseHeaders(b);
  for (const header of new Set([...oldHeaders.keys(), ...newHeaders.keys()])) {
    const oldValue = oldHeaders.get(header);
    const newValue = newHeaders.get(header);
    const classification =
      oldValue === undefined
        ? site === 'reply' && object(resolve(newDoc, newValue)).required === true
          ? 'breaking'
          : 'additive'
        : newValue === undefined
          ? site === 'reply'
            ? 'additive'
            : 'breaking'
          : parameterVerdict(oldDoc, oldValue, newDoc, newValue, site);
    if (classification) changes.push({ header, classification });
  }
  return changes;
}
