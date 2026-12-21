import { formSchemas, type DeclaredSchema } from '../ir/declared-schema.js';
import { foldHeaderName } from '../ir/parameter-key.js';
import type { FormEncoding } from '../ir/types.js';
import { mediaTypeEssence, mediaTypeParameters } from '../utils/media-type.js';
import type { MediaTypeBody, RequestBodySide } from './media-types.js';
import {
  declaredMediaType,
  jsonEncodedOnBothSides,
  parameterContentTypeShift,
  serializationShift,
  styleShift,
} from './params.js';
import type { FormEncodingChange } from './types.js';
import { declarations, object, schemaVerdict } from './wire-schema.js';

/** The default for an array part follows its items. A schema may name
 * itself, directly or through another component. */
function defaultContentType(form: DeclaredSchema | undefined, property: string): string {
  if (!form) return 'text/plain';
  const { document, schema } = form;
  const read = declarations(document);
  const properties = object(object(read(schema)).properties);
  let part = Object.hasOwn(properties, property) ? properties[property] : undefined;
  const seen = new Set<unknown>();
  while (!seen.has(part)) {
    seen.add(part);
    const field = object(read(part));
    const type = Array.isArray(field.type) ? field.type.find((name) => name !== 'null') : field.type;
    if (type === 'array') {
      part = field.items;
      continue;
    }
    if (type === 'object' || field.properties || field.additionalProperties) return 'application/json';
    if (field.format === 'binary' || field.format === 'base64' || field.contentEncoding)
      return 'application/octet-stream';
    break;
  }
  return 'text/plain';
}

/** OpenAPI 3.0 only uses style on URL-encoded properties. In 3.1 an
 * explicit query-style setting takes precedence over contentType. A
 * multipart value then travels as fields instead of a media-typed part,
 * even when the explicit setting is the usual query default. */
function effectivePart(
  part: FormEncoding,
  mediaType: string,
  form: DeclaredSchema | undefined,
): FormEncoding & { queryFields?: boolean } {
  const essence = mediaTypeEssence(mediaType);
  const legacy = String(form?.document.openapi).startsWith('3.0');
  if (essence !== 'application/x-www-form-urlencoded' && (legacy || essence !== 'multipart/form-data')) {
    return { contentType: part.contentType, headers: part.headers };
  }
  if (!legacy && (part.style !== undefined || part.explode !== undefined || part.allowReserved !== undefined)) {
    return { ...part, contentType: undefined, queryFields: essence === 'multipart/form-data' };
  }
  return part;
}

/** A part may accept a list of media types, including wildcards. */
function contentTypes(list: string): string {
  return list
    .split(',')
    .map((type) => JSON.stringify([mediaTypeEssence(type), mediaTypeParameters(type)]))
    .sort()
    .join(',');
}

function headersOf(part: FormEncoding) {
  return new Map((part.headers ?? []).map((header) => [foldHeaderName(header.name), header]));
}

/** Only compare encodings on paired representations. A change to one
 * property belongs to that media type even if another type was selected
 * as the operation's main body. */
export function formEncodingChanges(
  before: Pick<MediaTypeBody, 'mediaType' | 'encoding'>,
  after: Pick<MediaTypeBody, 'mediaType' | 'encoding'>,
  side: RequestBodySide,
): FormEncodingChange[] {
  const a = before.encoding;
  const b = after.encoding;
  if (!a && !b) return [];
  const oldForm = a && formSchemas.get(a);
  const newForm = b && formSchemas.get(b);
  const changes: FormEncodingChange[] = [];
  const caller = side === 'caller';
  for (const property of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
    const left = effectivePart(a && Object.hasOwn(a, property) ? a[property] : {}, before.mediaType, oldForm);
    const right = effectivePart(b && Object.hasOwn(b, property) ? b[property] : {}, after.mediaType, newForm);
    const change = (details: string, breaking: boolean, headerName?: string) => {
      changes.push({
        mediaType: after.mediaType,
        property,
        ...(headerName !== undefined && { headerName }),
        details,
        classification: breaking ? 'breaking' : 'additive',
      });
    };
    const from = left.queryFields ? null : (left.contentType ?? defaultContentType(oldForm ?? newForm, property));
    const to = right.queryFields ? null : (right.contentType ?? defaultContentType(newForm ?? oldForm, property));
    if ((from === null) !== (to === null)) {
      change(`serialization ${from ?? 'query fields'} → ${to ?? 'query fields'}`, true);
    } else {
      const style = styleShift(left, right, 'query');
      if (style) change(style, true);
      if (from !== null && to !== null && contentTypes(from) !== contentTypes(to)) {
        change(`content type ${from} → ${to}`, true);
      }
    }

    const oldHeaders = headersOf(left);
    const newHeaders = headersOf(right);
    for (const key of new Set([...oldHeaders.keys(), ...newHeaders.keys()])) {
      const old = oldHeaders.get(key);
      const next = newHeaders.get(key);
      if (!old || !next) {
        if (next)
          change(next.required ? 'required header added' : 'optional header added', caller && next.required, next.name);
        if (old) change('header removed', true, old.name);
        continue;
      }
      if (old.required !== next.required) {
        change(next.required ? 'optional → required' : 'required → optional', caller === next.required, next.name);
      }
      const serialization = parameterContentTypeShift(old, next) ?? serializationShift(old, next, 'header');
      if (serialization) change(serialization.details, !jsonEncodedOnBothSides(old, next), next.name);
      const verdict = schemaVerdict(
        oldForm?.document ?? {},
        old.schema,
        newForm?.document ?? {},
        next.schema,
        caller ? 'request' : 'response',
        !declaredMediaType(old) && !declaredMediaType(next),
      );
      if (verdict) change('header schema changed', verdict === 'breaking', next.name);
    }
  }
  return changes;
}
