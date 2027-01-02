import type { Operation, RequestBodyContent } from './types.js';

/**
 * How a media type is read, and which media type a request body is read
 * from. A media type is compared by its essence: `type/subtype`, without
 * parameters and in lower case. The parser picks the content entry that
 * `Operation.requestBody` is typed from by that essence, in a fixed order
 * (`pickRequestBodyMediaType`). The public-client surface asks the same
 * rule when it drops the media type that the parser picked
 * (`toPublicClientSurface`). The two go through this module, so one rule
 * answers each question.
 */

/** One `name=value` parameter of a media type, the name lower-cased and the value decoded. */
export interface MediaTypeParameter {
  name: string;
  value: string;
}

/** A media type read into its essence and its parameters (`parseMediaType`). */
export interface ParsedMediaType {
  /** `type/subtype`, trimmed and lower-cased. */
  essence: string;
  /** The parameters in document order, names lower-cased, quoted values decoded. */
  parameters: MediaTypeParameter[];
}

/* Separate parameters or ranges only outside quoted parameter values. */
export function splitMediaType(contentType: string, separator: ';' | ','): string[] {
  const segments: string[] = [];
  let segment = '';
  let quoted = false;
  for (let i = 0; i < contentType.length; i++) {
    const char = contentType[i];
    if (quoted) {
      if (char === '\\' && i + 1 < contentType.length) {
        segment += char + contentType[++i];
        continue;
      }
      if (char === '"') quoted = false;
      segment += char;
      continue;
    }
    if (char === separator) {
      segments.push(segment);
      segment = '';
      continue;
    }
    if (char === '"') quoted = true;
    segment += char;
  }
  segments.push(segment);
  return segments;
}

/**
 * A media type read as RFC 9110 §8.3.1 writes it: `type/subtype`, then
 * `;`-separated `name=value` parameters whose value is a token or a
 * quoted-string. A `;` inside a quoted-string does not end a parameter
 * (`profile="https://example.com/a;b"` is one parameter), a backslash inside
 * one escapes the next character (`"say \"hi\""` reads `say "hi"`), and the
 * quotes are not part of the value. The essence is trimmed and lower-cased,
 * and so is every parameter name (they are case-insensitive); a value keeps
 * its case, since whether it matters depends on the parameter. A parameter
 * written without `=` has the empty value, an empty segment (`a;;b`) is
 * skipped, and a quoted-string nobody closes runs to the end of the key.
 * This is the one reader every media-type question goes through — the
 * essence, the model-name fragment and the differ's comparison of
 * parameters — so they agree on where a parameter ends.
 */
export function parseMediaType(contentType: string): ParsedMediaType {
  const segments = splitMediaType(contentType, ';');
  const [first = '', ...rest] = segments;
  const parameters: MediaTypeParameter[] = [];
  for (const raw of rest) {
    const parameter = raw.trim();
    if (parameter.length === 0) continue;
    const separator = parameter.indexOf('=');
    const name = (separator === -1 ? parameter : parameter.slice(0, separator)).trim().toLowerCase();
    const value = separator === -1 ? '' : unquote(parameter.slice(separator + 1).trim());
    parameters.push({ name, value });
  }
  return { essence: first.trim().toLowerCase(), parameters };
}

/** A parameter value decoded: a quoted-string without its quotes and with its escapes resolved, a token as written. */
function unquote(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  let value = '';
  for (let i = 1; i < raw.length; i++) {
    const char = raw[i];
    if (char === '\\' && i + 1 < raw.length) {
      value += raw[++i];
      continue;
    }
    if (char === '"') break;
    value += char;
  }
  return value;
}

/**
 * A media type's essence — `type/subtype` without parameters, trimmed and
 * lower-cased (RFC 9110 §8.3.1): `application/json; charset=utf-8`,
 * `APPLICATION/JSON` and ` application/json ` are all `application/json`.
 * The essence is what decides how a request or response body is typed and
 * encoded; the content keys themselves stay as written wherever the IR
 * carries them (`responseContentTypes`, `contentTypes`).
 */
export function mediaTypeEssence(contentType: string): string {
  return parseMediaType(contentType).essence;
}

/**
 * Whether a media type is `application/json` itself, by essence
 * (`application/json; charset=utf-8`, `APPLICATION/JSON`): the JSON
 * spelling a request body pick and a response body read prefer over a
 * `+json` type declared beside it.
 */
export function isPlainJsonMediaType(contentType: string): boolean {
  return mediaTypeEssence(contentType) === 'application/json';
}

/**
 * Whether a media type is JSON by essence: `application/json` itself, or any
 * type with the `+json` structured-syntax suffix (`application/vnd.api+json`,
 * `application/merge-patch+json`, `application/problem+json`). The one rule
 * for what a JSON body is, on a request and on a response alike; which JSON
 * spelling wins when several are declared is `isPlainJsonMediaType`'s.
 */
export function isJsonMediaType(contentType: string): boolean {
  const essence = mediaTypeEssence(contentType);
  return essence === 'application/json' || essence.endsWith('+json');
}

/**
 * Whether a media type is XML by essence: `application/xml`, `text/xml`, or
 * a type with the `+xml` structured-syntax suffix (`image/svg+xml`,
 * `application/atom+xml`).
 */
export function isXmlMediaType(contentType: string): boolean {
  const essence = mediaTypeEssence(contentType);
  return essence === 'application/xml' || essence === 'text/xml' || essence.endsWith('+xml');
}

/**
 * Whether a media type is a form by essence:
 * `application/x-www-form-urlencoded` or a `multipart/*` type. The schema of
 * such a body names its fields or its parts. The parser asks this before it
 * reads the `encoding` map of a request body, and `isRawBytesMediaType` asks
 * it too.
 */
export function isFormMediaType(contentType: string): boolean {
  const essence = mediaTypeEssence(contentType);
  return essence === 'application/x-www-form-urlencoded' || essence.startsWith('multipart/');
}

/**
 * The media types of a parsed text syntax whose name has no `json` token
 * and no `yaml` token: the JSON line formats (each line is one JSON value),
 * JSON5, and the report of a Content Security Policy, which is JSON.
 */
const PARSED_SYNTAX_MEDIA_TYPES: readonly string[] = [
  'application/jsonl',
  'application/jsonlines',
  'application/x-jsonlines',
  'application/ndjson',
  'application/x-ndjson',
  'application/x-ldjson',
  'application/json5',
  'application/csp-report',
];

/**
 * Whether a media type names a text syntax that a client parses into
 * values, by essence. The schema of such a body describes those values:
 *
 * - JSON (`isJsonMediaType`) and XML (`isXmlMediaType`);
 * - a subtype with the token `json` or `yaml`, where `.`, `-` and `+`
 *   divide the tokens: `application/x-amz-json-1.1`, `application/x-json`,
 *   `application/json-seq`, `application/geo+json-seq`, `application/yaml`,
 *   `application/x-yaml`, `application/vnd.yaml` and the `+yaml` suffix;
 * - the names of `PARSED_SYNTAX_MEDIA_TYPES`.
 *
 * This reading is wider than `isJsonMediaType`. That function says which
 * body the parser types as JSON, and it does not change here.
 */
function isParsedSyntaxMediaType(essence: string): boolean {
  if (isJsonMediaType(essence) || isXmlMediaType(essence) || PARSED_SYNTAX_MEDIA_TYPES.includes(essence)) return true;
  const tokens = essence.slice(essence.indexOf('/') + 1).split(/[.+-]/);
  return tokens.includes('json') || tokens.includes('yaml');
}

/**
 * Whether the body under a media type is raw bytes, whatever its schema
 * says. This is true for each concrete media type that is not structured:
 * `application/zip`, `audio/mpeg`, `image/png`, `application/pdf`,
 * `application/octet-stream`. Such a key names one format, and the client
 * gets or sends the bytes of that format. So an omitted schema,
 * `{ type: 'string', format: 'binary' }` and a `contentMediaType` describe
 * the same body.
 *
 * The answer is `false` for:
 *
 * - a media range (`image/*`, `application/*`, `*\/*`,
 *   `application/*+json`): a range also includes structured types
 *   (`image/svg+xml`, `application/json`);
 * - a `text/*` type and a form (`isFormMediaType`);
 * - a text syntax that a client parses into values (JSON, XML, YAML, the
 *   JSON line formats: `isParsedSyntaxMediaType`);
 * - a key that is not `type/subtype`.
 *
 * The function compares the media type by essence, so parameters and
 * letter case do not change the answer: `Application/Zip; x=1` is
 * `application/zip`.
 *
 * This is the one rule for raw bytes on the wire. `oagen diff` asks it
 * before it compares the declared schemas of a body (`bodySchemaVerdict`).
 * It is not the list of media types the SDK types as a binary string
 * (`BINARY_RESPONSE_MEDIA_TYPES`), but each type of that list is raw bytes
 * here too.
 */
export function isRawBytesMediaType(contentType: string): boolean {
  const essence = mediaTypeEssence(contentType);
  const [type, subtype, ...rest] = essence.split('/');
  if (!type || !subtype || rest.length > 0 || essence.includes('*')) return false;
  return type !== 'text' && !isFormMediaType(essence) && !isParsedSyntaxMediaType(essence);
}

/**
 * Whether a raw bytes media type can name only bytes:
 * `application/octet-stream` and `application/pdf`
 * (`BINARY_RESPONSE_MEDIA_TYPES`), and each image type that is raw bytes
 * (`image/png`, `image/tiff`; not `image/svg+xml`). No parsed format has
 * such a name, so a schema under it always describes a byte string.
 *
 * Another raw bytes media type can name a parsed format that no list knows
 * (`application/cbor`, `application/msgpack`, `application/x-protobuf`).
 * There the document decides: `oagen diff` uses the raw bytes reading only
 * while no version declares a parsed value (`bodySchemaVerdict`).
 */
export function isBytesOnlyMediaType(contentType: string): boolean {
  const essence = mediaTypeEssence(contentType);
  if (!isRawBytesMediaType(essence)) return false;
  return BINARY_RESPONSE_MEDIA_TYPES.includes(essence) || essence.startsWith('image/');
}

/** How a request body is put on the wire (`Operation.requestBodyEncoding`). */
export type RequestBodyEncoding = NonNullable<Operation['requestBodyEncoding']>;

/**
 * The media types a request body is read from, in the order the pick tries
 * them (`pickRequestBodyMediaType`). Each is matched by essence — `type/subtype`
 * with parameters stripped and case folded (`mediaTypeEssence`), so
 * `application/json; charset=utf-8`, `APPLICATION/JSON` and
 * `multipart/form-data; boundary=x` read as their bare types — and a `+json`
 * media type (`application/vnd.api+json`, `application/merge-patch+json`) is
 * JSON. A media range (`application/*`, `application/*+json`) is never read:
 * the picked essence is the request's `Content-Type`, which a range cannot
 * be. A JSON or form body is read only when it declares a schema, so an
 * `application/json` entry without one yields to a later media type that has
 * one; a binary or text body may legitimately declare none.
 */
const REQUEST_BODY_MEDIA_TYPES: ReadonlyArray<{
  matches: (essence: string) => boolean;
  encoding: RequestBodyEncoding;
  schemaRequired: boolean;
}> = [
  // The one JSON rule requests and responses share (`isJsonMediaType`), in
  // the order `jsonResponseSchema` applies it: `application/json` itself
  // first, then any `+json` type — on a request a concrete one only, while a
  // response is still read under `application/*+json`.
  { matches: isPlainJsonMediaType, encoding: 'json', schemaRequired: true },
  {
    matches: (essence) => isJsonMediaType(essence) && !isPlainJsonMediaType(essence) && !essence.includes('*'),
    encoding: 'json',
    schemaRequired: true,
  },
  { matches: (essence) => essence === 'multipart/form-data', encoding: 'form-data', schemaRequired: true },
  {
    matches: (essence) => essence === 'application/x-www-form-urlencoded',
    encoding: 'form-urlencoded',
    schemaRequired: true,
  },
  { matches: (essence) => essence === 'application/octet-stream', encoding: 'binary', schemaRequired: false },
  { matches: (essence) => essence === 'text/plain', encoding: 'text', schemaRequired: false },
];

/** The wire encoding a media type implies by essence (`REQUEST_BODY_MEDIA_TYPES`); `undefined` for one the pick never reads. */
export function requestBodyEncodingOf(contentType: string): RequestBodyEncoding | undefined {
  const essence = mediaTypeEssence(contentType);
  return REQUEST_BODY_MEDIA_TYPES.find(({ matches }) => matches(essence))?.encoding;
}

/** The entry that a request body is read from, with the essence of its media type and its wire encoding. */
export interface PickedRequestBodyMediaType<T> {
  entry: T;
  /** The essence of the media type of `entry`: the value of `Operation.requestBodyContentType`. */
  essence: string;
  /** The value of `Operation.requestBodyEncoding`. */
  encoding: RequestBodyEncoding;
}

/**
 * Pick the entry that a request body is read from, among the media types
 * that the body declares. `entries` holds them in document order, and
 * `contentTypeOf` gives the media type of an entry as written.
 *
 * The pick tries the tiers of `REQUEST_BODY_MEDIA_TYPES` in order:
 * `application/json`, a concrete `+json` media type, `multipart/form-data`,
 * `application/x-www-form-urlencoded`, `application/octet-stream`, then
 * `text/plain`. In one tier, the first entry in document order is the pick.
 * A JSON entry or a form entry is read only when `hasSchema` says that it
 * declares a schema. The result is `undefined` when no entry is read.
 *
 * `selectRequestBodyContent` (the parser) asks this for the `content` map
 * of the document. `toPublicClientSurface` asks it for the entries of
 * `Operation.requestBodyContents` that stay on the public-client surface.
 */
export function pickRequestBodyMediaType<T>(
  entries: readonly T[],
  contentTypeOf: (entry: T) => string,
  hasSchema: (entry: T) => boolean,
): PickedRequestBodyMediaType<T> | undefined {
  for (const { matches, encoding, schemaRequired } of REQUEST_BODY_MEDIA_TYPES) {
    const index = entries.findIndex(
      (entry) => matches(mediaTypeEssence(contentTypeOf(entry))) && (!schemaRequired || hasSchema(entry)),
    );
    if (index !== -1) {
      const entry = entries[index];
      return { entry, essence: mediaTypeEssence(contentTypeOf(entry)), encoding };
    }
  }
  return undefined;
}

/**
 * Pick the entry of `Operation.requestBodyContents` that `requestBody` is
 * read from, among `contents`. This is the pick that the parser makes for
 * the document that declares only those media types
 * (`pickRequestBodyMediaType`). `toPublicClientSurface` asks it when it
 * drops the media type that the parser picked.
 *
 * The pick over all the entries of an operation is the entry that shares
 * the TypeRef of `requestBody`.
 */
export function pickRequestBodyContent(
  contents: readonly RequestBodyContent[],
): PickedRequestBodyMediaType<RequestBodyContent> | undefined {
  return pickRequestBodyMediaType(contents, (content) => content.contentType, requestBodyContentHasSchema);
}

/**
 * Whether an entry of `requestBodyContents` declares a schema, as the pick
 * asks it of a JSON entry and of a form entry. Such an entry says it in one
 * of two ways:
 *
 * - by its type: an entry without a schema has the type `unknown`, so each
 *   other type comes from a schema;
 * - by `RequestBodyContent.untypedSchema`, when its schema gives the type
 *   `unknown` too (`{}`).
 *
 * The parser writes the flag with this function: it sets the flag on an
 * entry that declares a schema when the answer here is `false` without it.
 * So the answer is the fact of the document for each entry that the pick
 * asks. An IR built without the flag is read by the type only.
 *
 * Do not ask this of an `application/octet-stream` or `text/plain` entry.
 * Such an entry has a string type without a schema, and the pick reads it
 * with or without one.
 */
export function requestBodyContentHasSchema(content: RequestBodyContent): boolean {
  return content.untypedSchema === true || !(content.type.kind === 'primitive' && content.type.type === 'unknown');
}

/**
 * The media types a response body is typed as a binary string under, by
 * essence, in the order the fixed-order pick tries them
 * (`primaryBodySchema`). Their schema is never read.
 */
export const BINARY_RESPONSE_MEDIA_TYPES: readonly string[] = ['application/octet-stream', 'application/pdf'];
