import type { DeclaredSchema } from '../ir/declared-schema.js';
import { foldHeaderName } from '../ir/parameter-key.js';
import type { FormEncoding } from '../ir/types.js';
import { mediaTypeEssence } from '../utils/media-type.js';
import { partFormats } from './media-ranges.js';
import type { MediaTypeBody, RequestBodySide } from './media-types.js';
import {
  declaredMediaType,
  jsonEncodedOnBothSides,
  parameterContentTypeShift,
  schemaExplodes,
  styleShift,
} from './params.js';
import type { FormEncodingChange } from './types.js';
import { declarations, object, schemaVerdict } from './wire-schema.js';

function formProperties(form: DeclaredSchema) {
  const read = declarations(form.document);
  const properties = new Map(Object.entries(object(object(read(form.schema)).properties)));
  const hidden = (name: string) => object(read(properties.get(name))).readOnly === true;
  return { read, properties, hidden };
}

/** List the parts that only one of two form schemas declares. Such a part
 * is an addition or a removal for the schema comparison, and its entry in
 * `encoding` belongs to that change. For each other part, an absent entry
 * is the default entry. */
export function unpairedParts(before: DeclaredSchema, after: DeclaredSchema): Set<string> {
  const old = formProperties(before).properties;
  const next = formProperties(after).properties;
  return new Set([...old.keys(), ...next.keys()].filter((name) => old.has(name) !== next.has(name)));
}

/** The default for an array part follows its items. A schema may name
 * itself, directly or through another component. */
function defaultContentType(form: ReturnType<typeof formProperties> | undefined, property: string): string {
  if (!form) return 'text/plain';
  const { read, properties } = form;
  let part = properties.get(property);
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

function headersOf(part: FormEncoding) {
  return new Map((part.headers ?? []).map((header) => [foldHeaderName(header.name), header]));
}

/** Only compare encodings on paired representations. A change to one
 * property belongs to that media type even if another type was selected
 * as the operation's main body. */
export function formEncodingChanges(
  before: Pick<MediaTypeBody, 'mediaType' | 'encoding' | 'form'>,
  after: Pick<MediaTypeBody, 'mediaType' | 'encoding' | 'form'>,
  side: RequestBodySide,
): FormEncodingChange[] {
  const a = before.encoding;
  const b = after.encoding;
  const oldForm = before.form;
  const newForm = after.form;
  if (!a && !b && !(oldForm && newForm)) return [];
  const prior = oldForm && formProperties(oldForm);
  const updated = newForm && formProperties(newForm);
  const properties = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  // A format change can alter a multipart default on its own. Only
  // compare shared properties here. The schema handles additions and removals.
  if (prior && updated && mediaTypeEssence(before.mediaType).startsWith('multipart/')) {
    for (const name of prior.properties.keys()) if (updated.properties.has(name)) properties.add(name);
  }
  const changes: FormEncodingChange[] = [];
  const caller = side === 'caller';
  for (const property of properties) {
    // Both operation and webhook form parts are request fields. Changes
    // in visibility itself are handled by the schema comparison.
    if (prior?.hidden(property) || updated?.hidden(property)) continue;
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
    const from = left.queryFields ? null : (left.contentType ?? defaultContentType(prior, property));
    const to = right.queryFields ? null : (right.contentType ?? defaultContentType(updated, property));
    if ((from === null) !== (to === null)) {
      change(`serialization ${from ?? 'query fields'} → ${to ?? 'query fields'}`, true);
    } else {
      const style = styleShift(
        left,
        right,
        'query',
        (value) =>
          schemaExplodes(oldForm?.document ?? {}, prior?.properties.get(property), value) ||
          schemaExplodes(newForm?.document ?? {}, updated?.properties.get(property), value),
      );
      if (style) change(style, true);
      if (from !== null && to !== null) {
        const formats = partFormats(from, to, caller);
        if (formats) change(`content type ${from} → ${to}`, formats === 'breaking');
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
      const content = parameterContentTypeShift(old, next);
      if (content) change(content.details, !jsonEncodedOnBothSides(old, next), next.name);
      const parameter = !declaredMediaType(old) && !declaredMediaType(next);
      if (parameter) {
        const style = styleShift(
          old,
          next,
          'header',
          (value) =>
            schemaExplodes(oldForm?.document ?? {}, old.schema, value) ||
            schemaExplodes(newForm?.document ?? {}, next.schema, value),
        );
        if (style) change(style, true, next.name);
      }
      const verdict = schemaVerdict(
        oldForm?.document ?? {},
        old.schema,
        newForm?.document ?? {},
        next.schema,
        caller ? 'request' : 'payload',
        parameter,
      );
      if (verdict) change('header schema changed', verdict === 'breaking', next.name);
    }
  }
  return changes;
}
