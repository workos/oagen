import { receiverReplies } from '../ir/declared-schema.js';
import type { Callback, Webhook } from '../ir/types.js';
import type {
  CallbackModified,
  CallbackRemoved,
  CallbackSite,
  Change,
  ParamChange,
  ReceivedRequestModified,
  RequestBodyContentTypesChange,
  WebhookModified,
  WebhookRemoved,
} from './types.js';
import { RECEIVED_REQUEST, WHOLE, classified, flagParts, listParts, withPartsOf } from './breaking-parts.js';
import {
  jsonEncodedOnBothSides,
  locatedParams,
  paramKey,
  parameterContentTypeShift,
  serializationShift,
} from './params.js';
import {
  defaultShift,
  deprecationDetails,
  deprecationFlip,
  descriptionShift,
  parameterNameShift,
  requestBodyEncodingDetails,
  requestBodyEncodingShift,
  requestBodyRequiredCompared,
  summaryShift,
  tagsShift,
  type RequestBodyEncodingShift,
} from './classify.js';
import { formatChangeDetails, primitivesDifferOnlyByFormat, renameDetails, typeRefsEqual } from './models.js';
import { constraintsShift, constraintsSides } from './constraints.js';
import { classifySecurityChange, securityShift, type DocumentSecurity } from './security.js';
import { contentVerdict } from './wire-content.js';
import { responseHeaderChanges } from './wire-responses.js';
import { diffRequestBodyContentTypes, ownRepresentationKept } from './media-types.js';
import { compatibleShape, compatibleTupleChange, oneShape, renamedFieldType, type DocumentShapes } from './shapes.js';

/**
 * The key that pairs a webhook of the old document with one of the new
 * document: its `httpMethod` and its `name`. `diffWebhooks` and
 * `detectRenames` use it, so the two pair the same webhooks.
 */
export function webhookKey(webhook: Pick<Webhook, 'name' | 'httpMethod'>): string {
  return `${webhook.httpMethod} ${webhook.name}`;
}

/** The key that pairs two callbacks of one owner: `httpMethod`, `name` and `expression`. See `webhookKey`. */
export function callbackKey(callback: Pick<Callback, 'name' | 'expression' | 'httpMethod'>): string {
  return `${callback.httpMethod}\n${callback.name}\n${callback.expression}`;
}

/**
 * Report webhooks added, removed and modified between two specs. A webhook is
 * keyed by `name` + `httpMethod` (one `webhooks` key may declare several
 * methods), so a method change is a removal plus an addition.
 * `documentSecurity` — the two documents' `security` — lets a webhook that
 * declares none of its own be compared on what it inherits; `diffSpecs`
 * passes it, a direct caller may leave it out. Each pair's callbacks are
 * compared right after it (`diffCallbacks`; #382).
 */
export function diffWebhooks(
  oldWebhooks: Webhook[],
  newWebhooks: Webhook[],
  documentSecurity?: DocumentSecurity,
  shapes?: DocumentShapes,
): Change[] {
  const changes: Change[] = [];
  const oldByKey = new Map(oldWebhooks.map((w) => [webhookKey(w), w]));
  const newByKey = new Map(newWebhooks.map((w) => [webhookKey(w), w]));

  for (const [k, webhook] of newByKey) {
    if (!oldByKey.has(k)) {
      changes.push({
        kind: 'webhook-added',
        name: webhook.name,
        httpMethod: webhook.httpMethod,
        classification: 'additive',
      });
    }
  }

  for (const [k, webhook] of oldByKey) {
    if (!newByKey.has(k)) {
      changes.push(
        classified<WebhookRemoved>(
          { kind: 'webhook-removed', name: webhook.name, httpMethod: webhook.httpMethod },
          WHOLE,
        ),
      );
    }
  }

  for (const [k, newWebhook] of newByKey) {
    const oldWebhook = oldByKey.get(k);
    if (!oldWebhook) continue;

    const modified = diffReceivedRequest(oldWebhook, newWebhook, documentSecurity, shapes);
    if (modified) {
      // The change is `modified` under the webhook's name, so it breaks for
      // the parts `modified` was classified from.
      const change: WebhookModified = {
        kind: 'webhook-modified',
        name: newWebhook.name,
        httpMethod: newWebhook.httpMethod,
        ...modified,
      };
      changes.push(withPartsOf(change, modified));
    }
    changes.push(
      ...diffCallbacks(
        oldWebhook.callbacks ?? [],
        newWebhook.callbacks ?? [],
        { webhookName: newWebhook.name, webhookMethod: newWebhook.httpMethod },
        documentSecurity,
        shapes,
      ),
    );
  }

  return changes;
}

/**
 * Report the callbacks of one operation or webhook pair added, removed and
 * modified between two specs, on the `site` that names the owner (#382). A
 * callback is keyed by `name` + `expression` + `httpMethod` — one
 * `callbacks` key may map several runtime expressions to path items, each
 * declaring several methods — so an expression or method edit is a removal
 * plus an addition, as a webhook's method edit is. A pair is compared
 * exactly as a webhook pair is (`diffReceivedRequest`), from the receiver's
 * side, and its own callbacks right after it, on a site that lists the
 * callbacks between (`parents`, outermost first). The owner's own change
 * is the caller's to report first; an owner only one document carries
 * never reaches here, so its callbacks report nothing.
 */
export function diffCallbacks(
  oldCallbacks: Callback[],
  newCallbacks: Callback[],
  site: CallbackSite,
  documentSecurity?: DocumentSecurity,
  shapes?: DocumentShapes,
): Change[] {
  const changes: Change[] = [];
  const identity = ({ name, expression, httpMethod }: Callback) => ({ name, expression, httpMethod });
  const oldByKey = new Map(oldCallbacks.map((c) => [callbackKey(c), c]));
  const newByKey = new Map(newCallbacks.map((c) => [callbackKey(c), c]));

  for (const [k, callback] of newByKey) {
    if (!oldByKey.has(k)) {
      changes.push({ kind: 'callback-added', ...identity(callback), ...site, classification: 'additive' });
    }
  }

  for (const [k, callback] of oldByKey) {
    if (!newByKey.has(k)) {
      changes.push(classified<CallbackRemoved>({ kind: 'callback-removed', ...identity(callback), ...site }, WHOLE));
    }
  }

  for (const [k, newCallback] of newByKey) {
    const oldCallback = oldByKey.get(k);
    if (!oldCallback) continue;

    const modified = diffReceivedRequest(oldCallback, newCallback, documentSecurity, shapes);
    if (modified) {
      const change: CallbackModified = { kind: 'callback-modified', ...identity(newCallback), ...site, ...modified };
      changes.push(withPartsOf(change, modified));
    }
    changes.push(
      ...diffCallbacks(
        oldCallback.callbacks ?? [],
        newCallback.callbacks ?? [],
        { ...site, parents: [...(site.parents ?? []), identity(newCallback)] },
        documentSecurity,
        shapes,
      ),
    );
  }

  return changes;
}

/**
 * Compare a request the SDK user receives — a webhook, or a callback — from
 * the receiver's side: its parameters (`diffWebhookParams`), payload
 * (`diffWebhookBody`), accepted responses (`diffWebhookResponses`),
 * `deprecated` flag, security, tags, summary and description. `undefined` when nothing differs;
 * otherwise the fields a `webhook-modified` or `callback-modified` change
 * carries, classified breaking when any part is.
 */
export function diffReceivedRequest(
  oldNode: Webhook,
  newNode: Webhook,
  documentSecurity?: DocumentSecurity,
  shapes?: DocumentShapes,
): ReceivedRequestModified | undefined {
  const paramChanges = diffWebhookParams(oldNode, newNode, shapes);
  const body = diffWebhookBody(oldNode, newNode, shapes);
  const responses = diffWebhookResponses(oldNode, newNode);
  // Additive either way: the handler's signature is unchanged, but a
  // changelog has to say it, so a flipped flag alone is a change.
  const deprecation = deprecationFlip(oldNode, newNode);
  const deprecatedChanged = deprecation !== undefined;
  // What the request carries, `node.security ?? document security` on
  // each side, resolved as an operation's is; read from the receiver's
  // side, so what the sender may now present must still carry what the
  // handler checked for.
  const security = securityShift(oldNode, newNode, documentSecurity);
  const securityChanged = security !== undefined;
  const securityBreaking =
    security !== undefined &&
    classifySecurityChange(security.oldSecurity, security.newSecurity, 'receiver') === 'breaking';
  // Additive always, as on an operation.
  const tags = tagsShift(oldNode, newNode);
  const tagsChanged = tags !== undefined;
  // Additive always, as on an operation: the text beside the handler.
  const summary = summaryShift(oldNode, newNode);
  const description = descriptionShift(oldNode, newNode);
  if (
    paramChanges.length === 0 &&
    body.changes.length === 0 &&
    responses.changes.length === 0 &&
    !deprecatedChanged &&
    !securityChanged &&
    !tagsChanged &&
    !summary &&
    !description
  ) {
    return undefined;
  }

  // What makes the request breaking, part by part: the payload, the
  // accepted responses, the security, and each parameter change that
  // breaks. The classification is read from this list (`classified`), and
  // an approval names its entries (#754). The report gives the payload one
  // flag, so the payload is one part.
  const parts = [
    ...flagParts<(typeof RECEIVED_REQUEST.flags)[number]>({
      requestBodyChanged: body.breaking,
      responsesChanged: responses.breaking,
      securityChanged: securityBreaking,
    }),
    ...listParts(RECEIVED_REQUEST, 'paramChanges', paramChanges),
  ];
  const details = [...body.changes, ...responses.changes];
  return classified<ReceivedRequestModified>(
    {
      paramChanges,
      requestBodyChanged: body.changes.length > 0,
      ...body.encoding,
      ...(body.mediaTypes ? { requestBodyContentTypeChange: body.mediaTypes } : {}),
      responsesChanged: responses.changes.length > 0,
      deprecatedChanged,
      ...deprecation,
      securityChanged,
      ...security,
      tagsChanged,
      ...tags,
      ...(summary ? { summaryChanged: true, ...summary } : {}),
      ...(description ? { descriptionChanged: true, ...description } : {}),
      ...(details.length > 0 ? { details: details.join('; ') } : {}),
    },
    parts,
  );
}

/**
 * Compare what the handler is handed as a body, from the receiver's side:
 *
 * - type changed, gained or lost: breaking — it is the handler's parameter
 *   type — unless it changed to one in which the handler still finds what it
 *   read (`compatibleShape` for the reader, through `shapes`: a new model
 *   with every old field, each of the same type and required wherever it was;
 *   #753), which is still reported (`payload type changed`), and additive.
 * - encoding changed: breaking when the representation the sender now uses
 *   — the media type the new payload is read from, with its shape — is not
 *   one the old spec declared with a shape the handler's reading still
 *   holds for (judged as a retype is, `compatibleShape` for the reader
 *   through `shapes`), so the handler decodes a wire format it never saw;
 *   additive when the old spec already declared it (a media type dropped
 *   beside a kept one). A payload without media-type lists reads as
 *   breaking. Read through `requestBodyEncodingShift`, the function
 *   `diffOperations` reads an operation's body encoding with — so, as on an
 *   operation, compared only while both sides carry a `requestBody`: one
 *   appearing or disappearing takes its encoding with it and is `payload
 *   added` / `payload removed` alone, and none is read from a payload
 *   carried in `requestBodyContents` alone — and carried as `encoding`
 *   beside the `details` string so the change can report both sides.
 * - required → optional: breaking — a handler that assumed a body may get none.
 * - optional → required: additive — the body is now always there.
 *   The flag is compared whenever both sides carry a payload the parser
 *   keeps it on — one read as `requestBody`, or one carried in
 *   `requestBodyContents` alone (under `application/xml` alone, say),
 *   which a handler is handed by the flag just the same (#528) — read
 *   through `requestBodyRequiredCompared`, the function `diffOperations`
 *   reads a body's flag with, so a payload appearing or disappearing takes
 *   its flag with it. The flag is only ever `true` on a webhook, so an
 *   absent one on a carried payload reads as optional.
 * - media types changed, both sides declaring a payload — read as
 *   `requestBody` or carried in `requestBodyContents` alone, as the flag's
 *   rule reads it, so a payload under `application/xml` alone gaining
 *   `text/csv` is reported: one the sender can newly use, or whose body
 *   changed type, is breaking — the handler must decode it — unless the
 *   handler still finds what it read in the new type, as for the payload
 *   itself; one it can no longer use, or one that only changed a parameter
 *   other than `charset`, is additive. Compared by essence as an operation's are
 *   (`diffRequestBodyContentTypes`), and carried structured as `mediaTypes`
 *   beside the `details` strings.
 */
function diffWebhookBody(
  oldWebhook: Webhook,
  newWebhook: Webhook,
  shapes?: DocumentShapes,
): {
  changes: string[];
  breaking: boolean;
  encoding?: RequestBodyEncodingShift;
  mediaTypes?: RequestBodyContentTypesChange;
} {
  const changes: string[] = [];
  let breaking = false;

  const oldBody = oldWebhook.requestBody;
  const newBody = newWebhook.requestBody;
  const sameType = oldBody && newBody ? typeRefsEqual(oldBody, newBody) : !oldBody && !newBody;
  if (!sameType) {
    changes.push(!oldBody ? 'payload added' : !newBody ? 'payload removed' : 'payload type changed');
    if (!oldBody || !newBody || !compatibleShape(oldBody, newBody, 'reader', shapes)) breaking = true;
  }

  const encoding = requestBodyEncodingShift(oldWebhook, newWebhook);
  if (encoding) {
    changes.push(requestBodyEncodingDetails(encoding));
    // From the receiver's side: what the sender now sends must be a
    // representation the old handler already decoded. The sides stay in
    // old → new order, with `shapes`, so the documents are read the right
    // way round; `side` picks whose body must survive.
    if (!ownRepresentationKept(oldWebhook, newWebhook, 'receiver', shapes)) breaking = true;
  }

  const wasRequired = oldWebhook.requestBodyRequired === true;
  const isRequired = newWebhook.requestBodyRequired === true;
  if (requestBodyRequiredCompared(oldWebhook, newWebhook) && wasRequired !== isRequired) {
    changes.push(isRequired ? 'body optional → required' : 'body required → optional');
    if (!isRequired) breaking = true;
  }

  const mediaTypes = diffRequestBodyContentTypes(oldWebhook, newWebhook, 'receiver', shapes);
  if (mediaTypes) {
    const said = (what: string, list: string[]): string[] =>
      list.length > 0 ? [`payload media type${list.length > 1 ? 's' : ''} ${list.join(', ')} ${what}`] : [];
    changes.push(...said('added', mediaTypes.added), ...said('removed', mediaTypes.removed));
    changes.push(...said('retyped', mediaTypes.retyped));
    changes.push(...mediaTypes.reparameterized.map(({ from, to }) => `payload media type ${from} → ${to}`));
    for (const { mediaType, property, headerName, details } of mediaTypes.encodingChanges ?? []) {
      const header = headerName === undefined ? '' : ` header ${headerName}`;
      changes.push(`payload ${mediaType} part ${property}${header} ${details}`);
    }
    if (mediaTypes.classification === 'breaking') breaking = true;
  }

  return { changes, breaking, ...(encoding ? { encoding } : {}), ...(mediaTypes ? { mediaTypes } : {}) };
}

/**
 * The handler writes the reply and the API reads it. For each status code
 * that remains accepted, the new API must accept every representation an
 * old handler could send, just as for an operation's request body (#947).
 * A description alone still has no effect.
 */
function diffWebhookResponses(oldWebhook: Webhook, newWebhook: Webhook): { changes: string[]; breaking: boolean } {
  const before = new Map(oldWebhook.responses.map((r) => [r.statusCode, receiverReplies.get(r)]));
  const after = new Map(newWebhook.responses.map((r) => [r.statusCode, receiverReplies.get(r)]));
  const removed = [...before.keys()].filter((code) => !after.has(code));
  const added = [...after.keys()].filter((code) => !before.has(code));
  const changes: string[] = [];
  let breaking = removed.length > 0;
  if (removed.length > 0) changes.push(`accepted response ${removed.join(', ')} removed`);
  if (added.length > 0) changes.push(`accepted response ${added.join(', ')} added`);
  for (const [code, reply] of after) {
    const old = before.get(code);
    // Only parser output has declarations. An absent declaration on a
    // hand-built IR entry tells us nothing about what replies it accepts.
    if (!old || !reply) continue;
    const verdict = contentVerdict(old.document, old.content, reply.document, reply.content, 'reply');
    if (verdict) changes.push(`accepted response ${code} body changed`);
    if (verdict === 'breaking') breaking = true;
    for (const change of responseHeaderChanges(old.document, old, reply.document, reply, 'reply')) {
      changes.push(`accepted response ${code} header ${change.header} changed`);
      if (change.classification === 'breaking') breaking = true;
    }
  }
  return { changes, breaking };
}

/**
 * Diff a webhook's parameters in every location it carries them — header,
 * query and cookie, through the `locatedParams` walk an operation's
 * `diffParams` uses too — from the receiver's side, which inverts the
 * request-side rules `classifyParamChange` applies to an operation: the
 * receiver reads these values and never supplies them. Parameters are
 * matched by location and name (`paramKey`, a header's name case-folded),
 * since OpenAPI lets a header and a query parameter share a name, and every
 * change carries its `paramLocation`.
 *
 * - added: additive, required or not — the sender simply starts carrying it.
 * - name changed: only a header's case can (`X-Pet-Signature` →
 *   `x-pet-signature`); additive, as on an operation — the wire reads it
 *   the same (RFC 9110 §5.1).
 * - removed: breaking — handler code that read it has nothing to read.
 * - type changed: breaking; format-only changes are additive, as elsewhere.
 *   With `shapes`, a type that only has a new name (the same shape,
 *   `renamedFieldType`; #920) is additive, with `details` that name the two
 *   types, as on an operation's parameter.
 * - limits changed (the parameter's own `constraints` and its type's at
 *   every level, `constraintsShift`): breaking if a subschema or content
 *   declaration widens what the receiver can get (#942).
 * - optional → required: additive (now always present);
 *   required → optional: breaking (code that assumed presence breaks).
 * - default changed: additive with details, as the receiver sets no defaults;
 *   kept visible because it may still change what the receiver observes.
 * - deprecated flipped: additive either way, as on an operation's parameter —
 *   the value is still carried with the same type and requiredness.
 */
function diffWebhookParams(oldWebhook: Webhook, newWebhook: Webhook, shapes?: DocumentShapes): ParamChange[] {
  const changes: ParamChange[] = [];
  const oldByKey = new Map(locatedParams(oldWebhook).map((e) => [paramKey(e.loc, e.p.name), e]));
  const newByKey = new Map(locatedParams(newWebhook).map((e) => [paramKey(e.loc, e.p.name), e]));

  for (const [k, { p, loc }] of newByKey) {
    if (!oldByKey.has(k)) {
      changes.push({ kind: 'param-added', paramName: p.name, classification: 'additive', paramLocation: loc });
    }
  }

  for (const [k, { p, loc }] of oldByKey) {
    if (!newByKey.has(k)) {
      changes.push({ kind: 'param-removed', paramName: p.name, classification: 'breaking', paramLocation: loc });
    }
  }

  for (const [k, { p: newParam, loc }] of newByKey) {
    const oldEntry = oldByKey.get(k);
    if (!oldEntry) continue;
    const oldParam = oldEntry.p;
    const name = newParam.name;

    const renamed = parameterNameShift(oldParam, newParam);
    if (renamed) {
      changes.push({
        kind: 'param-name-changed',
        paramName: name,
        classification: 'additive',
        paramLocation: loc,
        ...renamed,
      });
    }

    // True when the new type is the same shape with a different name (#920).
    const renamedType = renamedFieldType(oldParam.type, newParam.type, shapes);
    if (!typeRefsEqual(oldParam.type, newParam.type)) {
      if (primitivesDifferOnlyByFormat(oldParam.type, newParam.type)) {
        changes.push({
          kind: 'param-format-changed',
          paramName: name,
          classification: 'additive',
          paramLocation: loc,
          details: formatChangeDetails(oldParam.type, newParam.type),
        });
      } else if (renamedType) {
        changes.push({
          kind: 'param-type-changed',
          paramName: name,
          classification: 'additive',
          paramLocation: loc,
          details: renameDetails(oldParam.type, newParam.type),
        });
      } else {
        const additive = compatibleTupleChange(oldParam.type, newParam.type, 'reader');
        changes.push({
          kind: 'param-type-changed',
          paramName: name,
          classification: additive ? 'additive' : 'breaking',
          paramLocation: loc,
        });
      }
    }

    // The limits the parameter and its type carry, at every level. For
    // a type with a new name, two variants that are
    // one shape are the same type, as for a field (`SameVariant`).
    const limits = constraintsShift(
      oldParam,
      newParam,
      renamedType ? (old, variant) => oneShape(old, variant, shapes) : 'byType',
    );
    if (limits) {
      changes.push({
        kind: 'param-constraints-changed',
        paramName: name,
        classification: limits.widensResponse ? 'breaking' : 'additive',
        paramLocation: loc,
        ...constraintsSides(limits),
        details: limits.details,
      });
    }

    // The media type the value is serialized in (`Parameter.contentType`,
    // or the one an unread `content` map declares) moved: the handler
    // decodes the value the sender now encodes another way, so breaking from
    // the receiver's side too, like a type change — unless both sides are
    // read from a JSON media type, which the handler decodes alike.
    const reencoded = parameterContentTypeShift(oldParam, newParam);
    if (reencoded) {
      changes.push({
        kind: 'param-content-type-changed',
        paramName: name,
        classification: jsonEncodedOnBothSides(oldParam, newParam) ? 'additive' : 'breaking',
        paramLocation: loc,
        ...reencoded,
      });
    }

    const serialization = serializationShift(oldParam, newParam, loc, shapes);
    if (serialization) {
      changes.push({
        kind: 'param-serialization-changed',
        paramName: name,
        classification: 'breaking',
        paramLocation: loc,
        ...serialization,
      });
    }

    if (oldParam.required !== newParam.required) {
      changes.push({
        kind: 'param-required-changed',
        paramName: name,
        classification: newParam.required ? 'additive' : 'breaking',
        paramLocation: loc,
        details: newParam.required ? 'optional → required' : 'required → optional',
      });
    }

    const defaults = defaultShift(oldParam, newParam);
    if (defaults) {
      changes.push({
        kind: 'param-default-changed',
        paramName: name,
        classification: 'additive',
        paramLocation: loc,
        ...defaults,
      });
    }

    const deprecation = deprecationFlip(oldParam, newParam);
    if (deprecation) {
      changes.push({
        kind: 'param-deprecated-changed',
        paramName: name,
        classification: 'additive',
        paramLocation: loc,
        ...deprecation,
        details: deprecationDetails(deprecation.newDeprecated),
      });
    }

    // The text beside the parameter, additive as on an operation.
    const description = descriptionShift(oldParam, newParam);
    if (description) {
      changes.push({
        kind: 'param-description-changed',
        paramName: name,
        classification: 'additive',
        paramLocation: loc,
        ...description,
      });
    }
  }

  return changes;
}
