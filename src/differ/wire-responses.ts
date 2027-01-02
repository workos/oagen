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

/** A 2xx status code or the `2XX` range. Each key is a status code, a range
 * in upper case or `default`. */
function listsSuccess(entries: Map<string, WireObject>) {
  for (const key of entries.keys()) if (key.startsWith('2')) return true;
  return false;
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
  /** The body and header changes between two responses. The loop and the
   * rule for a new 201 status use this one comparison. */
  const compared = (status: string, a: WireObject, b: WireObject) => {
    const found: ResponseChange[] = [];
    const lostBody = Object.keys(object(a.content)).length > 0 && Object.keys(object(b.content)).length === 0;
    const body = lostBody ? 'breaking' : contentVerdict(oldDoc, a.content, newDoc, b.content, site);
    if (body) found.push({ kind: 'response-body-changed', status, classification: body });
    for (const change of responseHeaderChanges(oldDoc, a, newDoc, b, site)) {
      found.push({ kind: 'response-header-changed', status, ...change });
    }
    return found;
  };
  for (const status of new Set([...before.keys(), ...after.keys()])) {
    const a = effective(before, status);
    const b = effective(after, status);
    if (!a || !b) {
      // A client can keep handling an error the server no longer sends.
      // A client also reads a new error status. RFC 9110 section 15 tells
      // it to read an unrecognized status code as the x00 code of its class.
      // The old document makes no statement about the body of a status
      // that no exact code, range or default covers.
      // A document that lists a 2xx names its success response. Its default
      // is then the statement for the statuses that it does not list. The
      // other document makes no statement about those statuses.
      // For acknowledgements, the client benefits from more accepted codes.
      // The API is the HTTP client of an acknowledgement. It reads a 4xx or
      // 5xx that the new document does not list as the x00 of its class.
      // Thus the removal is compatible when the new document lists that x00.
      // A client reads a 201 that it does not know as the 200. Thus a new
      // 201 is compatible when the client can read it as the 200 entry of
      // the old document. Each other 2xx code has a meaning of its own: a
      // 202 is not the result, a 204 has no content, a 206 is a part of the
      // body. A 2XX range covers those codes, so they stay a change. A
      // removed 2xx stays a change for the client.
      const error = /^[45]/.test(status);
      const ok = before.get('200');
      const readAsOk = () =>
        !!b &&
        !!ok &&
        status === '201' &&
        compared(status, ok, b).every((change) => change.classification !== 'breaking');
      const additive =
        side === 'request'
          ? !!b || (error && after.has(status[0] + '00'))
          : error || readAsOk() || (status === 'default' && listsSuccess(before) && listsSuccess(after));
      changes.push({
        kind: b ? 'response-added' : 'response-removed',
        status,
        classification: additive ? 'additive' : 'breaking',
      });
      continue;
    }
    changes.push(...compared(status, a, b));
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
