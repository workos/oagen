import type {
  ApiSpec,
  ErrorResponse,
  Operation,
  PaginationEndOfIteration,
  ResponseContent,
  ResponseHeader,
  ServerEntry,
  StatusRange,
  TypeRef,
} from '../ir/types.js';
import { foldHeaderName } from '../ir/parameter-key.js';
import { resolveServerUrl } from '../ir/server-url.js';
import { diffServers } from './servers.js';
import {
  diffRequestBodyContentTypes,
  ownRepresentationKept,
  mediaTypeBodies,
  pairByName,
  pairMediaTypeBodies,
  reparameterizedBodies,
  respelling,
  retypedBodies,
  type MediaTypeBody,
} from './media-types.js';
import { compatibleShape, compatibleTupleChange, oneShape, renamedFieldType, type DocumentShapes } from './shapes.js';
import type {
  Change,
  OperationModified,
  OperationRemoved,
  ParamChange,
  ParamLocation,
  ResponseContentTypesChange,
  ResponseHeaderChange,
  ServerChange,
} from './types.js';
import { OPERATION_MODIFIED, WHOLE, classified, flagParts, listParts } from './breaking-parts.js';
import {
  jsonEncodedOnBothSides,
  locatedParams,
  paramKey,
  parameterContentTypeShift,
  serializationShift,
} from './params.js';
import { constraintsShift, constraintsSides } from './constraints.js';
import {
  classifyParamChange,
  classifyResponseHeaderChange,
  defaultShift,
  deprecationDetails,
  deprecationFlip,
  descriptionShift,
  extensionsShift,
  parameterNameShift,
  requestBodyEncodingShift,
  requestBodyRequiredCompared,
  summaryShift,
  tagsShift,
} from './classify.js';
import {
  addedUnionVariants,
  diffFields,
  formatChangeDetails,
  primitivesDifferOnlyByFormat,
  renameDetails,
  typeRefsEqual,
} from './models.js';
import { classifySecurityChange, securityShift, type DocumentSecurity } from './security.js';
import { diffCallbacks } from './webhooks.js';

/**
 * The two documents' `servers`, so `diffOperations` can resolve what an
 * operation is actually served from (`op.servers ?? document servers`).
 * `diffSpecs` supplies it; a direct caller may leave it out, in which case an
 * operation that inherits is compared as having no servers at all — which is
 * OpenAPI's default, `/`, and the same thing (#291).
 */
export interface DocumentServers {
  old: ServerEntry[] | undefined;
  new: ServerEntry[] | undefined;
}

/**
 * `documentSecurity` — the two documents' `security` — lets an operation that
 * declares none of its own be compared on what it inherits, exactly as
 * `documentServers` does for `servers`; `diffSpecs` passes both, a direct
 * caller may leave either out.
 */
export function diffOperations(
  serviceName: string,
  oldOps: Operation[],
  newOps: Operation[],
  documentServers?: DocumentServers,
  documentSecurity?: DocumentSecurity,
  shapes?: DocumentShapes,
): Change[] {
  const changes: Change[] = [];
  const oldByName = new Map(oldOps.map((o) => [o.name, o]));
  const newByName = new Map(newOps.map((o) => [o.name, o]));

  for (const [name] of newByName) {
    if (!oldByName.has(name)) {
      changes.push({
        kind: 'operation-added',
        serviceName,
        operationName: name,
        classification: 'additive',
      });
    }
  }

  for (const [name] of oldByName) {
    if (!newByName.has(name)) {
      changes.push(
        classified<OperationRemoved>({ kind: 'operation-removed', serviceName, operationName: name }, WHOLE),
      );
    }
  }

  for (const [name, newOp] of newByName) {
    const oldOp = oldByName.get(name);
    if (!oldOp) continue;

    const paramChanges = diffParams(oldOp, newOp, shapes);
    // `response` is `unknown` both for a 2xx/3xx without a body (a lone `204`
    // or `302`) and for none at all, so the operation gaining or losing its
    // only 2xx/3xx is told by `responseStatusCode` appearing or disappearing.
    const successGainedOrLost = (oldOp.responseStatusCode === undefined) !== (newOp.responseStatusCode === undefined);
    const responseChanged = !typeRefsEqual(oldOp.response, newOp.response) || successGainedOrLost;
    const requestBodyChanged = !requestBodiesEqual(oldOp.requestBody, newOp.requestBody);
    // The required flag is compared whenever both sides carry a body the
    // parser keeps it on — one read as `requestBody`, or one carried in
    // `requestBodyContents` alone (under `application/xml` alone, say),
    // which an SDK offers through its contents and makes mandatory by the
    // flag just the same (#528) — read through `requestBodyRequiredCompared`,
    // the function `diffWebhooks` reads a payload's flag with. A body
    // appearing or disappearing takes the flag with it: one read as
    // `requestBody` is already `requestBodyChanged`. An absent flag reads as
    // optional, as it does in OpenAPI.
    const requestBodyRequiredChanged =
      requestBodyRequiredCompared(oldOp, newOp) &&
      (oldOp.requestBodyRequired ?? false) !== (newOp.requestBodyRequired ?? false);
    // The wire format the SDK serializes the body as, read through the
    // function `diffWebhooks` reads a payload's encoding with, which
    // compares only while both sides carry a `requestBody`: a body
    // appearing or disappearing is already `requestBodyChanged`, so it
    // takes its encoding with it.
    const encoding = requestBodyEncodingShift(oldOp, newOp);
    const requestBodyEncodingChanged = encoding !== undefined;
    // The media types callers may send the body as, only while both sides
    // declare a body, likewise; judged from the caller's side, which sends
    // it. A body moving from JSON to a form media type sets this beside the
    // encoding flag: the JSON media type is removed and the form one added.
    const requestBodyContentTypeChange = diffRequestBodyContentTypes(oldOp, newOp, 'caller', shapes);
    const requestBodyContentTypesChanged = requestBodyContentTypeChange !== undefined;
    const httpMethodChanged = oldOp.httpMethod !== newOp.httpMethod;
    const pathChanged = oldOp.path !== newOp.path;
    const paginatedChanged = !!oldOp.pagination !== !!newOp.pagination;
    // Only comparable when both versions paginate; presence is paginatedChanged's job.
    const oldPagination = oldOp.pagination;
    const newPagination = newOp.pagination;
    const bothPaginated = !!oldPagination && !!newPagination;
    const paginationFieldChanged = (field: 'strategy' | 'param' | 'limitParam' | 'dataPath' | 'pageStart'): boolean =>
      bothPaginated && oldPagination?.[field] !== newPagination?.[field];
    const paginationStrategyChanged = paginationFieldChanged('strategy');
    const paginationParamChanged = paginationFieldChanged('param');
    const paginationLimitParamChanged = paginationFieldChanged('limitParam');
    const paginationDataPathChanged = paginationFieldChanged('dataPath');
    const paginationPageStartChanged = paginationFieldChanged('pageStart');
    const paginationEndOfIterationChanged =
      bothPaginated && !endOfIterationEqual(oldPagination?.endOfIteration, newPagination?.endOfIteration);
    const injectIdempotencyKeyChanged = oldOp.injectIdempotencyKey !== newOp.injectIdempotencyKey;
    const errorsDiff = classifyErrorsChange(oldOp.errors, newOp.errors, shapes);
    const errorsChanged = errorsDiff !== 'none';
    const responseContentTypeChanges = diffResponseContentTypes(oldOp, newOp, shapes);
    const responseContentTypesChanged = responseContentTypeChanges.length > 0;
    // The headers each response entry declares, which an SDK may expose as
    // typed accessors on a response wrapper (#296).
    const responseHeaderChanges = diffResponseHeaders(oldOp, newOp, shapes);
    const responseHeadersChanged = responseHeaderChanges.length > 0;
    // The status code `response` is read from (`responseStatusCode`, present
    // exactly when a 2xx or 3xx is declared), compared only while both sides
    // carry one, as `requestBodyRequired` is while both carry a body: an
    // operation gaining or losing its only 2xx/3xx is not a move but
    // `responseChanged`. The flag says the move happened; whether it breaks
    // callers is decided below (`responseStatusCodeBreaking`, #407) by
    // whether the new spec still declares the old code.
    const bothCarryStatus = oldOp.responseStatusCode !== undefined && newOp.responseStatusCode !== undefined;
    const responseStatusCodeChanged = bothCarryStatus && oldOp.responseStatusCode !== newOp.responseStatusCode;
    const status = responseStatusCodeChanged
      ? { oldResponseStatusCode: oldOp.responseStatusCode, newResponseStatusCode: newOp.responseStatusCode }
      : {};
    const fallbackDiff = classifyFallbackResponsesChange(oldOp, newOp, shapes);
    const fallbackResponsesChanged = fallbackDiff !== 'none';
    // Additive either way: the operation's signature is unchanged, but a
    // changelog has to say it, so a flipped flag alone is a change.
    const deprecation = deprecationFlip(oldOp, newOp);
    const deprecatedChanged = deprecation !== undefined;
    // `servers` is set only when the operation's effective servers differ from
    // the document's. Absent on both sides is "inherits" twice — a moved
    // document is the document-level diff's to report. Otherwise the lists the
    // operation is actually served from are compared, so a document that moves
    // to where the operation already pointed (its override vanishes) is no
    // change to the operation. Each change keeps the classification the
    // document-level diff gives it (#299).
    const serverChanges =
      !!oldOp.servers || !!newOp.servers
        ? effectiveServerChanges(
            oldOp.servers ?? documentServers?.old ?? [],
            newOp.servers ?? documentServers?.new ?? [],
          )
        : [];
    const serversChanged = serverChanges.length > 0;
    // What the operation's requests must carry, `op.security ?? document
    // security` on each side, by the same rule as `servers`: absent on both
    // sides inherits twice and is the document-level diff's to report.
    const security = securityShift(oldOp, newOp, documentSecurity);
    const securityChanged = security !== undefined;
    // Additive always: tags group and document the method and change nothing
    // a caller compiles against, but a changelog has to say it.
    const tags = tagsShift(oldOp, newOp);
    const tagsChanged = tags !== undefined;
    // Additive always, as a flipped flag is: the operation's own extensions
    // are not shape, but an emitter may read one, so a changelog has to say
    // it. The flag is present only when they differ (`extensionsShift`).
    const extensions = extensionsShift(oldOp, newOp);
    const extensionsChanged = extensions !== undefined;
    // Additive always too: the summary and the description are the text an
    // emitter writes beside the method. No signature moves, but the
    // generated code does, so each is a change by itself (`summaryShift`,
    // `descriptionShift`).
    const summary = summaryShift(oldOp, newOp);
    const description = descriptionShift(oldOp, newOp);
    // The list envelope's fields, matched by name while both specs paginate,
    // compared as a model's fields are: they sit on no model `diffModels`
    // reads, and the envelope an emitter types from them gains, loses or
    // retypes a property with them (#439). The envelope is only ever read,
    // so it is judged as a response-only model is. A companion object's own
    // fields are compared in the models diff (workos/oagen#369 round 2).
    const envelopeFieldChanges = bothPaginated
      ? diffFields(
          { fields: oldPagination?.envelopeFields ?? [] },
          { fields: newPagination?.envelopeFields ?? [] },
          'response',
          shapes,
        )
      : [];
    const envelopeFieldsChanged = envelopeFieldChanges.length > 0;

    const hasChanges =
      paramChanges.length > 0 ||
      responseChanged ||
      requestBodyChanged ||
      requestBodyRequiredChanged ||
      requestBodyEncodingChanged ||
      requestBodyContentTypesChanged ||
      httpMethodChanged ||
      pathChanged ||
      paginatedChanged ||
      paginationStrategyChanged ||
      paginationParamChanged ||
      paginationLimitParamChanged ||
      paginationDataPathChanged ||
      paginationPageStartChanged ||
      paginationEndOfIterationChanged ||
      injectIdempotencyKeyChanged ||
      errorsChanged ||
      responseContentTypesChanged ||
      responseHeadersChanged ||
      responseStatusCodeChanged ||
      fallbackResponsesChanged ||
      deprecatedChanged ||
      serversChanged ||
      securityChanged ||
      tagsChanged ||
      extensionsChanged ||
      summary !== undefined ||
      description !== undefined ||
      envelopeFieldsChanged;

    if (hasChanges) {
      // paginated: false→true is additive (SDK gains pagination helper)
      // paginated: true→false is breaking (SDK loses pagination helper)
      const paginatedBreaking = paginatedChanged && !newOp.pagination;
      // endOfIteration: unset→set is additive (the iterator stops one request
      // sooner); set→changed or set→unset is breaking (it stops at a different
      // point than callers observed before)
      const paginationEndOfIterationBreaking = paginationEndOfIterationChanged && !!oldPagination?.endOfIteration;
      // injectIdempotencyKey: false→true is additive (SDK gains idempotency key)
      // injectIdempotencyKey: true→false is breaking (SDK loses idempotency key)
      const injectIdempotencyKeyBreaking = injectIdempotencyKeyChanged && !newOp.injectIdempotencyKey;
      // requestBodyRequired: false→true is breaking (callers must now send the body)
      // requestBodyRequired: true→false is additive (callers may now omit it)
      const requestBodyRequiredBreaking = requestBodyRequiredChanged && !!newOp.requestBodyRequired;
      // requestBody: a body appearing as optional is additive — callers gain an
      // argument they may leave out, like an optional `param-added`. A body
      // appearing as required, a body disappearing, and a body changing type
      // are breaking, with two exceptions. A body written as an inline union
      // that only gained variants: callers may send the new variant but need
      // not, as for a named union's `variant-added` (`addedUnionVariants`,
      // #428). And a body moved to a type that accepts every body built for
      // the old one — a new model with every old field, each of the same type,
      // that requires nothing more (`compatibleShape` for the writer, #753).
      // An absent flag reads as optional, as it does in OpenAPI.
      const optionalRequestBodyAdded = !oldOp.requestBody && !!newOp.requestBody && !newOp.requestBodyRequired;
      const requestBodyStillAccepted =
        oldOp.requestBody && newOp.requestBody
          ? !!addedUnionVariants(oldOp.requestBody, newOp.requestBody) ||
            compatibleShape(oldOp.requestBody, newOp.requestBody, 'writer', shapes)
          : false;
      const requestBodyBreaking = requestBodyChanged && !optionalRequestBodyAdded && !requestBodyStillAccepted;
      // response: a new type is breaking, with the same two exceptions read
      // from the other side. A response written as an inline union that only
      // gained variants, which a reader may now receive as it may a new enum
      // value (#428). And a response moved to a type that gives a reader
      // everything it read — a new model with every old field, each of the same
      // type and required wherever it was (`compatibleShape` for the reader,
      // #753). Gaining or losing the only 2xx/3xx is breaking whatever the
      // body.
      const responseStillReadable =
        !!addedUnionVariants(oldOp.response, newOp.response) ||
        compatibleShape(oldOp.response, newOp.response, 'reader', shapes);
      const responseBreaking = responseChanged && (successGainedOrLost || !responseStillReadable);
      // responseStatusCode: a moved primary is breaking when the new spec no
      // longer declares the code the old primary answered with (a lone `200`
      // that became a lone `201`, a `302` that became a `301`, a `200` beside
      // a `202` that became a `201` beside the `202`): a caller that checks
      // the declared code — generated code, or the smoke helpers that read
      // `responseStatusCode` — stops matching, and a redirect moving between
      // temporary and permanent changes what caches may do. Additive when the
      // old code is still declared (a `200` added beside a lone `201` makes
      // the `200` the primary, but the `201` is still answered), so a caller
      // built for it still works (#407). "Declared" is the 2xx/3xx codes the
      // new operation answers with (`declaresSuccessCode`); errors, `default`
      // and ranges do not count.
      const responseStatusCodeBreaking =
        responseStatusCodeChanged && !declaresSuccessCode(newOp, oldOp.responseStatusCode);
      // requestBodyEncoding: an SDK built for the old spec keeps sending the
      // representation that spec's body was read from. Breaking when the new
      // spec no longer accepts it — that media type gone, or its shape
      // changed; additive when it still does, as when a media type the
      // parser prefers is added beside it (`application/json` beside a kept
      // `application/x-www-form-urlencoded`). A body without media-type
      // lists reads as breaking.
      const requestBodyEncodingBreaking =
        requestBodyEncodingChanged && !ownRepresentationKept(oldOp, newOp, 'caller', shapes);
      const errorsBreaking = errorsDiff === 'breaking';
      // A media type callers could send that is gone, or a secondary body
      // that changed shape in a way a writer notices, breaks them; one they
      // can newly send does not.
      const requestBodyContentTypesBreaking = requestBodyContentTypeChange?.classification === 'breaking';
      const fallbackBreaking = fallbackDiff === 'breaking';
      // security: breaking when a request built for the old requirements no
      // longer satisfies the new ones, read from the caller's side.
      const securityBreaking =
        security !== undefined &&
        classifySecurityChange(security.oldSecurity, security.newSecurity, 'caller') === 'breaking';

      // What makes the operation breaking, part by part: each flag that
      // breaks, and each entry that breaks of each list. The classification
      // is read from this list (`classified`), so the two cannot disagree,
      // and an approval names its entries (#754). A flag that is set is not
      // a part by that alone: `responseChanged` can be additive.
      const parts = [
        ...flagParts<(typeof OPERATION_MODIFIED.flags)[number]>({
          responseChanged: responseBreaking,
          responseStatusCodeChanged: responseStatusCodeBreaking,
          requestBodyChanged: requestBodyBreaking,
          requestBodyRequiredChanged: requestBodyRequiredBreaking,
          requestBodyEncodingChanged: requestBodyEncodingBreaking,
          requestBodyContentTypesChanged: requestBodyContentTypesBreaking,
          httpMethodChanged,
          pathChanged,
          paginatedChanged: paginatedBreaking,
          // The iterator sends a different parameter, page size or first page,
          // or reads a different array: a behavior change for every caller.
          paginationStrategyChanged,
          paginationParamChanged,
          paginationLimitParamChanged,
          paginationDataPathChanged,
          paginationPageStartChanged,
          paginationEndOfIterationChanged: paginationEndOfIterationBreaking,
          injectIdempotencyKeyChanged: injectIdempotencyKeyBreaking,
          errorsChanged: errorsBreaking,
          fallbackResponsesChanged: fallbackBreaking,
          securityChanged: securityBreaking,
        }),
        ...listParts(OPERATION_MODIFIED, 'paramChanges', paramChanges),
        // A media type callers could ask for that is gone, or a secondary body
        // that changed shape in a way a reader notices, breaks them; one they
        // can newly ask for, or one that only changed a parameter, does not.
        ...listParts(OPERATION_MODIFIED, 'responseContentTypeChanges', responseContentTypeChanges),
        // A header the SDK exposed that is gone, retyped or no longer always
        // sent breaks the code that read it; one added, respelled, deprecated
        // or now always sent does not.
        ...listParts(OPERATION_MODIFIED, 'responseHeaderChanges', responseHeaderChanges),
        // servers: breaking exactly when the same edit to the document's
        // `servers` would be — a server the callers could use is gone or its
        // resolved URL moved; an entry, a variable or an enum value added, an
        // enum lifted, or a variable the template never references changed, is
        // additive (#299). A `server-modified` entry brings its own parts:
        // the variable changes that break.
        ...listParts(OPERATION_MODIFIED, 'serverChanges', serverChanges),
        // envelope fields: breaking when an entry is (a field removed or
        // retyped, say), as a model is for its fields.
        ...listParts(OPERATION_MODIFIED, 'envelopeFieldChanges', envelopeFieldChanges),
      ];
      changes.push(
        classified<OperationModified>(
          {
            kind: 'operation-modified',
            serviceName,
            operationName: name,
            paramChanges,
            responseChanged,
            requestBodyChanged,
            requestBodyRequiredChanged,
            requestBodyEncodingChanged,
            ...encoding,
            requestBodyContentTypesChanged,
            ...(requestBodyContentTypeChange ? { requestBodyContentTypeChange } : {}),
            httpMethodChanged,
            pathChanged,
            paginatedChanged,
            paginationStrategyChanged,
            paginationParamChanged,
            paginationLimitParamChanged,
            paginationDataPathChanged,
            paginationPageStartChanged,
            paginationEndOfIterationChanged,
            injectIdempotencyKeyChanged,
            errorsChanged,
            responseContentTypesChanged,
            responseContentTypeChanges,
            responseHeadersChanged,
            responseHeaderChanges,
            responseStatusCodeChanged,
            ...status,
            fallbackResponsesChanged,
            deprecatedChanged,
            ...deprecation,
            serversChanged,
            serverChanges,
            securityChanged,
            ...security,
            tagsChanged,
            ...tags,
            ...(extensions ? { extensionsChanged: true, ...extensions } : {}),
            ...(summary ? { summaryChanged: true, ...summary } : {}),
            ...(description ? { descriptionChanged: true, ...description } : {}),
            ...(envelopeFieldsChanged ? { envelopeFieldChanges } : {}),
          },
          parts,
        ),
      );
    }
    // The operation's callbacks, right after its own change or where it
    // would be: compared as webhooks are, from the receiver's side (#382).
    changes.push(
      ...diffCallbacks(
        oldOp.callbacks ?? [],
        newOp.callbacks ?? [],
        { serviceName, operationName: name },
        documentSecurity,
        shapes,
      ),
    );
  }

  return changes;
}

function endOfIterationEqual(
  a: PaginationEndOfIteration | undefined,
  b: PaginationEndOfIteration | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.path === b.path;
}

/**
 * Whether `op` still answers with `code`: the 2xx/3xx codes an operation
 * declares are its primary's (`responseStatusCode`) and every entry of
 * `successResponses`, which the parser sets only when it declares more than
 * one. Errors, the `default` and range responses are not success codes a
 * caller was promised, so they do not count. What decides whether a moved
 * primary is breaking (#407): a lone `201` beside which a `200` was added
 * still declares the `201`; a lone `200` that became a lone `201`, or a
 * `200` beside a `202` that became a `201` beside the `202`, no longer
 * declares the `200`.
 */
function declaresSuccessCode(op: Operation, code: number | undefined): boolean {
  if (code === undefined) return false;
  return op.responseStatusCode === code || (op.successResponses ?? []).some((entry) => entry.statusCode === code);
}

/**
 * What changed about an operation's effective server list, in a way a caller
 * notices: the document-level diff's own answer (`diffServers`, #255), read
 * off the two lists as if each were a document — `baseUrl` is the first
 * entry resolved, as the parser sets it — and returned as it reports it,
 * each change with its own classification (#299). Anything it reports is a
 * change: a moved default host (`base-url-changed`, so a reorder counts
 * exactly when it moves the first entry's resolved URL), a server added or
 * removed by `url` template, and any variable change — the additive ones
 * included (a new enum value, a new variable, a lifted enum), which the
 * caller tells apart from the breaking ones by their classification.
 * Descriptions on a server or a variable, enum order, a repeated enum value
 * and position do not count there, so they do not here; neither does a URL
 * spelling `normalizeServerUrl` folds (scheme and host case, a default port,
 * a bare authority's `/`). Neither does the spelling of OpenAPI's default
 * server (#291): a list that is empty and one that is `/` alone (description
 * and variables aside, since `/` references no variable) are the same list
 * there, so an operation served from `/` written out and one served from a
 * document that declares nothing are served from the same place.
 */
export function effectiveServerChanges(oldServers: ServerEntry[], newServers: ServerEntry[]): ServerChange[] {
  return diffServers(asDocument(oldServers), asDocument(newServers));
}

/** A server list as the document-level diff reads a document: `baseUrl` is its first entry resolved, `''` without one. */
function asDocument(servers: ServerEntry[]): Pick<ApiSpec, 'baseUrl' | 'servers'> {
  return { baseUrl: servers.length > 0 ? resolveServerUrl(servers[0]).url : '', servers };
}

/**
 * One response entry's media types and headers, with what the parser left
 * off restored so the two specs' entries compare alike: an error that
 * declares only `application/json` with a schema carries no lists in the IR,
 * so its implicit JSON entry is restored from `type`; a response without
 * content has no bodies; one without `headers` has none. `contentEntries`
 * is the differ's one walk of every response kind an operation declares,
 * and `pairContentEntries` its one rule for which entry of the other spec
 * each is, so the media-type diff and the header diff compare the same
 * pairs.
 */
export interface ContentEntry {
  key: string;
  statusCode?: number;
  /** The fallback response this is, when it is one: `default` or a range. */
  fallback?: 'default' | StatusRange;
  /** The primary success response: the one `response` is the body of. */
  isPrimary: boolean;
  /**
   * The type that the IR selects for the entry: `response` for the primary,
   * the `type` of each other entry. Absent for an entry without a body.
   * `detectRenames` reads it for an entry that has no list of media types
   * (#868).
   */
  type?: TypeRef;
  /** The entry's media types, one per `contentTypes` entry, in document order. */
  bodies: MediaTypeBody[];
  /** The headers the entry declares, in document order; `[]` when it declares none. */
  headers: ResponseHeader[];
  /**
   * Whether another comparison reports a change to the own body when this
   * entry is paired with one of its own kind: `responseChanged` for the
   * primary, `errorsChanged` for an error. An alternate 2xx has none, so
   * even its own body is compared here — and so is a primary's when it is
   * paired with an alternate 2xx (the primary moved, or a lone 2xx paired
   * with the entry that offers its media types), since `responseChanged`
   * compares the two primaries, not that pair.
   */
  ownCoveredElsewhere: boolean;
}

const JSON_MEDIA_TYPE = 'application/json';

/**
 * Every response entry of an operation, keyed so the two specs' entries pair
 * up by status code: every 2xx/3xx entry as `success:<code>`, every error as
 * `error:<code>`, the `default` and each range response as
 * `fallback:<key>`. The primary success response (the one `response` is the
 * body of, read from the operation's own lists) is `success:<code>` too: the
 * entry of `responseStatusCode` when `successResponses` lists it — the
 * parser's own pick, so a primary that changes status still pairs with the
 * entry of its code — and, for a lone 2xx that `successResponses` does not
 * list, `responseStatusCode` itself, the code the parser read `response`
 * from, so a lone `201` pairs with the other spec's `201` whether that spec
 * declares it alone or beside a `200` it added. A primary that carries no
 * code — an operation declaring no 2xx/3xx at all, or a hand-built IR's
 * lone 2xx — is keyed `primary` (see `pairContentEntries` for what it pairs
 * with).
 */
export function contentEntries(op: Operation): ContentEntry[] {
  const entries: ContentEntry[] = [];
  const successes = [...(op.successResponses ?? [])].sort((a, b) => a.statusCode - b.statusCode);
  // The entry `response` was read from: the one of `responseStatusCode`
  // when the IR carries it, else — a hand-built IR without the code — the
  // one that shares `response`'s content list or type.
  const primaryEntry =
    successes.find((entry) => entry.statusCode === op.responseStatusCode) ??
    successes.find(
      (entry) =>
        (op.responseContents !== undefined && entry.contents === op.responseContents) ||
        typeRefsEqual(entry.type, op.response),
    );
  const primaryStatus = primaryEntry?.statusCode ?? op.responseStatusCode;
  // The primary's headers are `responseHeaders`, the same array as its
  // `successResponses` entry's when both exist (how the parser builds it);
  // a hand-built IR that sets only the entry's is read from the entry.
  entries.push({
    key: primaryStatus !== undefined ? `success:${primaryStatus}` : 'primary',
    ...(primaryStatus !== undefined ? { statusCode: primaryStatus } : {}),
    isPrimary: true,
    type: op.response,
    bodies: mediaTypeBodies(op.responseContentTypes ?? [], op.responseContents ?? [], op.response),
    headers: op.responseHeaders ?? primaryEntry?.headers ?? [],
    ownCoveredElsewhere: true,
  });
  for (const entry of successes) {
    if (entry === primaryEntry) continue;
    entries.push({
      key: `success:${entry.statusCode}`,
      statusCode: entry.statusCode,
      isPrimary: false,
      type: entry.type,
      bodies: mediaTypeBodies(entry.contentTypes ?? [], entry.contents ?? [], entry.type),
      headers: entry.headers ?? [],
      ownCoveredElsewhere: false,
    });
  }
  for (const error of op.errors) {
    const implicitJson: ResponseContent[] = error.type ? [{ contentType: JSON_MEDIA_TYPE, type: error.type }] : [];
    entries.push({
      key: `error:${error.statusCode}`,
      statusCode: error.statusCode,
      isPrimary: false,
      ...(error.type ? { type: error.type } : {}),
      bodies: mediaTypeBodies(
        error.contentTypes ?? implicitJson.map((c) => c.contentType),
        error.contents ?? implicitJson,
        error.type,
        JSON_MEDIA_TYPE,
      ),
      headers: error.headers ?? [],
      ownCoveredElsewhere: true,
    });
  }
  // A fallback's own body is its JSON entry, whose retype `fallbackResponsesChanged` reports.
  const fallbacks: Array<
    [
      'default' | StatusRange,
      { type?: TypeRef; contentTypes?: string[]; contents?: ResponseContent[]; headers?: ResponseHeader[] },
    ]
  > = [];
  if (op.defaultResponse) fallbacks.push(['default', op.defaultResponse]);
  for (const range of op.rangeResponses ?? []) fallbacks.push([range.range, range]);
  for (const [fallback, entry] of fallbacks) {
    entries.push({
      key: `fallback:${fallback}`,
      fallback,
      isPrimary: false,
      ...(entry.type ? { type: entry.type } : {}),
      bodies: mediaTypeBodies(entry.contentTypes ?? [], entry.contents ?? [], entry.type),
      headers: entry.headers ?? [],
      ownCoveredElsewhere: true,
    });
  }
  return entries;
}

/** `pairByName` over an entry's headers: spelled as written, folded as HTTP compares header names. */
export function pairResponseHeaders(
  oldHeaders: ResponseHeader[],
  newHeaders: ResponseHeader[],
): { pairs: Array<[ResponseHeader, ResponseHeader]>; added: ResponseHeader[]; removed: ResponseHeader[] } {
  return pairByName(
    oldHeaders,
    newHeaders,
    (header) => header.name,
    (header) => foldHeaderName(header.name),
  );
}

/**
 * Per response entry both specs have, the headers the new spec added,
 * removed, retyped, re-required, respelled, deprecated or re-limited, each
 * change carrying the entry's `statusCode` or `fallback`. Entries pair as
 * `diffResponseContentTypes` pairs them (`pairContentEntries`), so the entry
 * whose media types are compared with another's is the one whose headers
 * are; within an entry, headers pair by case-folded name
 * (`pairResponseHeaders`), so a header that only changed case is one header,
 * reported `header-name-changed`. A change is located at the entry of the
 * spec that declares what changed: a header removed at the old spec's
 * entry, one added or changed at the new spec's — so an operation that
 * lost its only 2xx, whose new primary carries no code, reports that
 * entry's headers under its old code, not nowhere. A 2xx the old spec declared and
 * the new does not has no other diff to report it, so each of its headers
 * is reported `header-removed`, as its media types are reported removed; an
 * error or fallback entry only one spec declares is the errors or fallback
 * diff's business, and a 2xx the new spec adds is no header change. A
 * webhook's accepted responses carry no headers in the IR, so `diffWebhooks`
 * has nothing of the kind to compare. `shapes` is for `headerChanges`.
 */
function diffResponseHeaders(oldOp: Operation, newOp: Operation, shapes?: DocumentShapes): ResponseHeaderChange[] {
  const oldEntries = contentEntries(oldOp);
  const newEntries = contentEntries(newOp);
  const pairs = pairContentEntries(oldEntries, newEntries);
  const paired = new Set<ContentEntry>();
  const changes: ResponseHeaderChange[] = [];
  // Every change says which response entry it is about, in the position
  // `ResponseContentTypesChange` reports an entry: a status code (a lone
  // 2xx's `responseStatusCode` included), or the fallback key, or neither
  // only for a lone 2xx of a hand-built IR that carries no code.
  const at = (entry: ContentEntry, change: ResponseHeaderChange): ResponseHeaderChange => {
    const { kind, headerName, ...rest } = change;
    return { kind, headerName, ...entryLocation(entry), ...rest };
  };
  for (const entry of newEntries) {
    const old = pairs.get(entry);
    if (!old) continue;
    paired.add(old);
    const { pairs: headers, added, removed } = pairResponseHeaders(old.headers, entry.headers);
    for (const header of added) changes.push(at(entry, classifyResponseHeaderChange('header-added', header.name)));
    for (const header of removed) changes.push(at(old, classifyResponseHeaderChange('header-removed', header.name)));
    for (const [before, after] of headers) {
      for (const change of headerChanges(before, after, shapes)) changes.push(at(entry, change));
    }
  }
  for (const old of oldEntries) {
    if (paired.has(old) || !old.key.startsWith('success:')) continue;
    for (const header of old.headers)
      changes.push(at(old, classifyResponseHeaderChange('header-removed', header.name)));
  }
  return changes;
}

/**
 * Where a response entry is, as a change reports it: its status code (a
 * lone 2xx's `responseStatusCode` included), else its fallback key, else
 * nothing — a primary that carries no code, which among the parser's
 * operations is only one declaring no 2xx/3xx, whose primary carries no
 * headers or media types of its own to report.
 */
function entryLocation(entry: ContentEntry): Pick<ResponseHeaderChange, 'statusCode' | 'fallback'> {
  return {
    ...(entry.statusCode !== undefined ? { statusCode: entry.statusCode } : {}),
    ...(entry.fallback !== undefined ? { fallback: entry.fallback } : {}),
  };
}

/**
 * What changed about one header both specs declare, in the order
 * `diffParams` reports a parameter's: its spelling, its type, the limits
 * its type carries at every level (`constraintsShift`; a `ResponseHeader`
 * carries none of its own), its requiredness, its `deprecated` flag, its
 * description. Each
 * kind is classified from the reader's side by
 * `classifyResponseHeaderChange`; the name is the new spec's spelling.
 *
 * With `shapes`, a type that `typeRefsEqual` finds different is also read
 * through to its shape, as a field type is (`renamedFieldType`; #867,
 * #920). A type that has the same shape and a different name is an
 * additive `header-type-changed` entry. Its `details` name the two types
 * (`renameDetails`). The models diff or the enums diff reports the rename.
 */
function headerChanges(before: ResponseHeader, after: ResponseHeader, shapes?: DocumentShapes): ResponseHeaderChange[] {
  const changes: ResponseHeaderChange[] = [];
  const name = after.name;
  const respelled = parameterNameShift(before, after);
  if (respelled) changes.push({ ...classifyResponseHeaderChange('header-name-changed', name), ...respelled });
  // True when the new type is the same shape with a different name (#920).
  const renamedType = renamedFieldType(before.type, after.type, shapes);
  if (!typeRefsEqual(before.type, after.type)) {
    if (primitivesDifferOnlyByFormat(before.type, after.type)) {
      changes.push({
        ...classifyResponseHeaderChange('header-format-changed', name),
        details: formatChangeDetails(before.type, after.type),
      });
    } else if (renamedType) {
      changes.push({
        kind: 'header-type-changed',
        headerName: name,
        classification: 'additive',
        details: renameDetails(before.type, after.type),
      });
    } else {
      const change = classifyResponseHeaderChange('header-type-changed', name);
      if (compatibleTupleChange(before.type, after.type, 'reader')) change.classification = 'additive';
      changes.push(change);
    }
  }
  // The limits the header's type carries, which `typeRefsEqual` passes
  // over. A widened schema can change what a caller receives (#942).
  // For a type with a new name, two variants that are one shape are the
  // same type, as for a field (`SameVariant`).
  const limits = constraintsShift(
    before,
    after,
    renamedType ? (old, variant) => oneShape(old, variant, shapes) : 'byType',
  );
  if (limits) {
    changes.push({
      ...classifyResponseHeaderChange('header-constraints-changed', name, limits.widensResponse),
      ...constraintsSides(limits),
      details: limits.details,
    });
  }
  const serialization = parameterContentTypeShift(before, after) ?? serializationShift(before, after, 'header', shapes);
  if (serialization) {
    changes.push({
      ...classifyResponseHeaderChange('header-serialization-changed', name, jsonEncodedOnBothSides(before, after)),
      ...serialization,
    });
  }

  if (before.required !== after.required) {
    changes.push(classifyResponseHeaderChange('header-required-changed', name, after.required));
  }
  const deprecation = deprecationFlip(before, after);
  if (deprecation) {
    changes.push({
      ...classifyResponseHeaderChange('header-deprecated-changed', name),
      ...deprecation,
      details: deprecationDetails(deprecation.newDeprecated),
    });
  }
  // The text an emitter writes beside the header (`descriptionShift`).
  const description = descriptionShift(before, after);
  if (description) {
    changes.push({ ...classifyResponseHeaderChange('header-description-changed', name), ...description });
  }
  return changes;
}

/**
 * Per response entry both specs have, the media types the new spec added,
 * removed, retyped or reparameterized. Media types are compared by essence
 * (`pairMediaTypeBodies`), as the parser types them, so a key that only
 * changed case, whitespace or `charset` is the same media type, and each is
 * reported as written in the spec that declares it; a pair whose other
 * parameters differ is reparameterized, which is additive. A retype is a
 * body whose shape changed (`retypedBodies`), left out only when another
 * comparison reports that very body: the entry's own body on both sides,
 * for two primaries (`responseChanged`) or two errors of one code
 * (`errorsChanged`) — never for a primary paired with an alternate 2xx. It
 * is breaking unless a reader of the old body still finds what it read in
 * the new one (`retypedBodies`, #753).
 * Entries pair by status code (`pairContentEntries`), a lone 2xx by its
 * `responseStatusCode`; two lone primaries of different codes pair with each
 * other, and only a lone 2xx that carries no code (a hand-built IR) pairs by
 * the media types it offers, else with the other spec's primary. An error
 * only one spec has is not a media-type change — a code that came or went
 * is the errors diff's business — and neither is a 2xx the new spec adds,
 * but a 2xx the old spec declared and the new does not has no other diff to
 * report it, so its media types are reported as removed: the formats
 * callers could ask for under that code are gone.
 */
function diffResponseContentTypes(
  oldOp: Operation,
  newOp: Operation,
  shapes?: DocumentShapes,
): ResponseContentTypesChange[] {
  const oldEntries = contentEntries(oldOp);
  const newEntries = contentEntries(newOp);
  const pairs = pairContentEntries(oldEntries, newEntries);
  const paired = new Set<ContentEntry>();
  const changes: ResponseContentTypesChange[] = [];
  for (const entry of newEntries) {
    const old = pairs.get(entry);
    if (!old) continue;
    paired.add(old);
    const { pairs: bodies, added, removed } = pairMediaTypeBodies(old.bodies, entry.bodies, shapes);
    const { retyped, breaking } = retypedBodies(
      bodies,
      old.ownCoveredElsewhere && entry.ownCoveredElsewhere,
      'reader',
      shapes,
    );
    const reparameterized = reparameterizedBodies(bodies);
    if (added.length === 0 && removed.length === 0 && retyped.length === 0 && reparameterized.length === 0) continue;
    // Located at the new spec's entry, or — when that entry carries no code
    // and the change only removes, as when an operation lost its only 2xx —
    // at the old spec's entry, which declared what is gone; as a removed
    // header is located at the old entry.
    const onlyRemoves = added.length === 0 && retyped.length === 0 && reparameterized.length === 0;
    const unlocated = entry.statusCode === undefined && entry.fallback === undefined;
    changes.push({
      ...entryLocation(onlyRemoves && unlocated ? old : entry),
      added: added.map((body) => body.mediaType),
      removed: removed.map((body) => body.mediaType),
      retyped,
      reparameterized: reparameterized.map(respelling),
      classification: removed.length > 0 || breaking ? 'breaking' : 'additive',
    });
  }
  // An error or fallback the old spec alone declares is the errors or
  // fallback diff's business; a 2xx is nobody else's.
  for (const old of oldEntries) {
    if (paired.has(old) || !old.key.startsWith('success:') || old.bodies.length === 0) continue;
    changes.push({
      statusCode: old.statusCode,
      added: [],
      removed: old.bodies.map((body) => body.mediaType),
      retyped: [],
      reparameterized: [],
      classification: 'breaking',
    });
  }
  return changes;
}

/**
 * Which old entry each new entry is compared with. Entries pair by key — a
 * status code, a lone 2xx's `responseStatusCode` included — so a lone `201`
 * pairs with the other spec's `201` whether that spec declares it alone or
 * beside a `200` it added, and the added `200` pairs with nothing. When
 * neither primary has a counterpart by code, both carry one, and each is
 * its side's only 2xx/3xx, the primary moved (a lone `201` became a lone
 * `200`): the two primaries pair, and `responseStatusCodeChanged` reports
 * the move once rather than every header and media type as removed under
 * one code and added under the other. A primary replaced among several
 * 2xx (`200` + `202` → `201` + `202`) is no move: the `200` is no longer
 * declared, so the two primaries pair with nothing and the old `200`'s
 * headers and media types are reported removed under its code, as they are
 * for a `200` dropped beside a kept `202`; the new `201` is a 2xx the new
 * spec adds, which is no header or media-type change (#408). Only
 * a primary that carries no code (keyed `primary`: an operation declaring no
 * 2xx/3xx at all, whose `response` is `unknown`, or a hand-built IR's lone
 * 2xx) falls back to shape: it pairs with the 2xx entry of the other side
 * that offers the very same media types, whatever that entry's code — the
 * response it most plausibly still is — and, when none does, with the other
 * side's primary; so an operation that lost its only 2xx pairs that entry
 * with its new, empty primary, and `diffResponseHeaders` and
 * `diffResponseContentTypes` report what it declared under its old code.
 * An old primary that carries no media types or headers either — the
 * primary of an operation that declared no 2xx/3xx carries neither — has
 * nothing to compare and pairs with nothing: every 2xx of the new spec is
 * one it adds, which is no header or media-type change (`responseChanged`
 * reports it), rather than one of them — the 2xx that offers no media
 * types, else the new primary — having all its headers and media types
 * reported added. A new entry nothing pairs with is left out of the map.
 */
export function pairContentEntries(
  oldEntries: ContentEntry[],
  newEntries: ContentEntry[],
): Map<ContentEntry, ContentEntry> {
  const before = new Map(oldEntries.map((entry) => [entry.key, entry]));
  const pairs = new Map<ContentEntry, ContentEntry>();
  for (const entry of newEntries) {
    const old = before.get(entry.key);
    if (old) pairs.set(entry, old);
  }
  const oldPrimary = oldEntries.find((entry) => entry.isPrimary);
  const newPrimary = newEntries.find((entry) => entry.isPrimary);
  if (!oldPrimary || !newPrimary || pairs.has(newPrimary)) return pairs;
  // The old primary is some new entry's by code (a lone `201` beside a new
  // `200`): the new primary is a 2xx the new spec adds, paired with nothing.
  if (new Set(pairs.values()).has(oldPrimary)) return pairs;
  if (oldPrimary.statusCode !== undefined && newPrimary.statusCode !== undefined) {
    // Two primaries that carry codes pair only when each is its side's only
    // 2xx/3xx: a lone `200` that became a lone `201` moved. One replaced
    // among several (`200` + `202` → `201` + `202`) did not — the `200` is no
    // longer declared — so neither primary pairs, and `diffResponseHeaders`
    // and `diffResponseContentTypes` report what the `200` declared as
    // removed under its code, as for a `200` dropped beside a kept `202`
    // (#408). Either way `diffOperations` classifies the move itself as
    // breaking when the new spec no longer declares the old code (#407), so
    // the lone move is breaking too, without headers or media types to
    // report; the pairing only decides what is reported beside the flag.
    if (isLoneSuccess(oldPrimary, oldEntries) && isLoneSuccess(newPrimary, newEntries)) {
      pairs.set(newPrimary, oldPrimary);
    }
  } else if (newPrimary.statusCode === undefined) {
    pairs.set(newPrimary, survivingEntry(newPrimary, oldEntries) ?? oldPrimary);
  } else if (oldPrimary.bodies.length > 0 || oldPrimary.headers.length > 0) {
    // Only when it has something to compare: the empty primary of an
    // operation declaring no 2xx/3xx pairs with nothing.
    pairs.set(survivingEntry(oldPrimary, newEntries) ?? newPrimary, oldPrimary);
  }
  return pairs;
}

/**
 * Whether `primary` is its side's only 2xx/3xx: no other `success:` entry
 * beside it. The condition under which two primaries of different codes
 * are one response that moved rather than one dropped and another added
 * (#408); `primary` carries a code here, so it is keyed `success:` itself.
 */
function isLoneSuccess(primary: ContentEntry, entries: ContentEntry[]): boolean {
  return !entries.some((entry) => entry !== primary && entry.key.startsWith('success:'));
}

/**
 * The 2xx entry among `others` that offers exactly `lone`'s media types,
 * order aside: one spelled the same way first, else one that offers them by
 * essence (`Text/HTML` + `application/pdf` still offers `application/pdf` +
 * `text/html`) — the primary among those, if any. The shape fallback
 * `pairContentEntries` uses for a lone 2xx that carries no
 * `responseStatusCode`.
 */
function survivingEntry(lone: ContentEntry, others: ContentEntry[]): ContentEntry | undefined {
  const candidates = others.filter((entry) => entry.isPrimary || entry.key.startsWith('success:'));
  // The entry spelled exactly as the lone one is the response it still is,
  // before any that only matches by essence: a `200` added beside an
  // unchanged `201` with `application/yaml; version=2` where the `201` has
  // `application/yaml` must not take the `201`'s place.
  const exact = candidates.filter((entry) => signature(entry, 'mediaType') === signature(lone, 'mediaType'));
  const byEssence = candidates.filter((entry) => signature(entry, 'essence') === signature(lone, 'essence'));
  const sameMediaTypes = exact.length > 0 ? exact : byEssence;
  return sameMediaTypes.find((entry) => entry.isPrimary) ?? sameMediaTypes[0];
}

/** An entry's media types as a multiset of their spellings or of their essences, order aside. */
function signature(entry: ContentEntry, by: 'mediaType' | 'essence'): string {
  return JSON.stringify(entry.bodies.map((body) => body[by]).sort());
}

function requestBodiesEqual(a: Operation['requestBody'], b: Operation['requestBody']): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return typeRefsEqual(a, b);
}

function classifyErrorsChange(
  oldErrors: ErrorResponse[],
  newErrors: ErrorResponse[],
  shapes?: DocumentShapes,
): 'none' | 'additive' | 'breaking' {
  return classifyKeyedResponsesChange(
    new Map(oldErrors.map((e) => [e.statusCode, e])),
    new Map(newErrors.map((e) => [e.statusCode, e])),
    shapes,
  );
}

/**
 * The fallback responses, keyed the way the spec keys them (`default`,
 * `4XX`), classified like `errors`: one added is additive (the SDK gains a
 * typed fallback), one removed is breaking, and one retyped is breaking
 * unless a reader still finds what it read (`classifyKeyedResponsesChange`).
 */
function classifyFallbackResponsesChange(
  oldOp: Operation,
  newOp: Operation,
  shapes?: DocumentShapes,
): 'none' | 'additive' | 'breaking' {
  const byKey = (op: Operation): Map<string, { type?: TypeRef }> => {
    const entries = new Map<string, { type?: TypeRef }>();
    if (op.defaultResponse) entries.set('default', op.defaultResponse);
    for (const range of op.rangeResponses ?? []) entries.set(range.range, range);
    return entries;
  };
  return classifyKeyedResponsesChange(byKey(oldOp), byKey(newOp), shapes);
}

/**
 * Responses matched by key (a status code, `default`, a range): a new key is
 * additive (the SDK gains an error class or typed fallback), a removed key is
 * breaking (it loses one), and a shared key whose body type changed is
 * breaking — a body gained or lost included — unless the new type gives a
 * reader everything it read from the old one (`compatibleShape` through
 * `shapes`: a new model with every old field, each of the same type and
 * required wherever it was; #753), which is a change still, and additive. A
 * key with no body on either side is unchanged.
 */
function classifyKeyedResponsesChange<K>(
  oldByKey: Map<K, { type?: TypeRef }>,
  newByKey: Map<K, { type?: TypeRef }>,
  shapes?: DocumentShapes,
): 'none' | 'additive' | 'breaking' {
  let hasAdditive = false;
  let hasBreaking = false;

  for (const key of newByKey.keys()) {
    if (!oldByKey.has(key)) hasAdditive = true;
  }

  for (const key of oldByKey.keys()) {
    if (!newByKey.has(key)) hasBreaking = true;
  }

  for (const [key, newEntry] of newByKey) {
    const oldEntry = oldByKey.get(key);
    if (!oldEntry) continue;
    if (!oldEntry.type && !newEntry.type) continue;
    if (!oldEntry.type || !newEntry.type) {
      hasBreaking = true;
    } else if (!typeRefsEqual(oldEntry.type, newEntry.type)) {
      if (compatibleShape(oldEntry.type, newEntry.type, 'reader', shapes)) hasAdditive = true;
      else hasBreaking = true;
    }
  }

  if (hasBreaking) return 'breaking';
  if (hasAdditive) return 'additive';
  return 'none';
}

/**
 * Diff an operation's parameters in every location it carries them — path,
 * query, header and cookie, through `locatedParams` — matched by location
 * and name (`paramKey`, which folds a header's name, so `X-Pet-Token` on
 * one side and `x-pet-token` on the other are one parameter, compared like
 * any other and reported as `param-name-changed` rather than as a removal
 * beside an addition — #295) and classified from the caller's side by
 * `classifyParamChange`. A paired parameter is compared on its spelling,
 * its type, its limits — its own `constraints` and those its type carries
 * at every level, which `typeRefsEqual` passes over (`constraintsShift`;
 * #599) — its media type, requiredness, default and `deprecated` flag.
 * Cookie parameters were left out of this walk until #294, so a change to
 * one came out as no change.
 *
 * With `shapes`, a type that `typeRefsEqual` finds different is also read
 * through to its shape, as a field type is (`renamedFieldType`; #867,
 * #920). A type that has the same shape and a different name is an
 * additive `param-type-changed` entry. Its `details` name the two types
 * (`renameDetails`). The models diff or the enums diff reports the rename.
 */
function diffParams(oldOp: Operation, newOp: Operation, shapes?: DocumentShapes): ParamChange[] {
  const changes: ParamChange[] = [];
  const oldByKey = new Map(locatedParams(oldOp).map((e) => [paramKey(e.loc, e.p.name), e]));
  const newByKey = new Map(locatedParams(newOp).map((e) => [paramKey(e.loc, e.p.name), e]));
  // Every entry says where its parameter lives, since the name alone no
  // longer identifies it.
  const at = (change: ParamChange, loc: ParamLocation): ParamChange => {
    change.paramLocation = loc;
    return change;
  };

  for (const [key, entry] of newByKey) {
    if (!oldByKey.has(key)) {
      changes.push(at(classifyParamChange('param-added', entry.p.name, entry.p.required), entry.loc));
    }
  }

  for (const [key, entry] of oldByKey) {
    if (!newByKey.has(key)) {
      changes.push(at(classifyParamChange('param-removed', entry.p.name), entry.loc));
    }
  }

  for (const [key, newEntry] of newByKey) {
    const oldEntry = oldByKey.get(key);
    if (!oldEntry) continue;
    const name = newEntry.p.name;
    const loc = newEntry.loc;

    const renamed = parameterNameShift(oldEntry.p, newEntry.p);
    if (renamed) {
      changes.push({ ...at(classifyParamChange('param-name-changed', name), loc), ...renamed });
    }

    // True when the new type is the same shape with a different name (#920).
    const renamedType = renamedFieldType(oldEntry.p.type, newEntry.p.type, shapes);
    if (!typeRefsEqual(oldEntry.p.type, newEntry.p.type)) {
      if (primitivesDifferOnlyByFormat(oldEntry.p.type, newEntry.p.type)) {
        const change = at(classifyParamChange('param-format-changed', name), loc);
        change.details = formatChangeDetails(oldEntry.p.type, newEntry.p.type);
        changes.push(change);
      } else if (renamedType) {
        const change = at({ kind: 'param-type-changed', paramName: name, classification: 'additive' }, loc);
        change.details = renameDetails(oldEntry.p.type, newEntry.p.type);
        changes.push(change);
      } else {
        const change = at(classifyParamChange('param-type-changed', name), loc);
        if (compatibleTupleChange(oldEntry.p.type, newEntry.p.type, 'writer')) change.classification = 'additive';
        changes.push(change);
      }
    }

    // The limits the parameter and its type carry, at every level, judged
    // from the caller's side: a keyword tightened rejects a value a caller
    // sends today, so it is breaking; loosened is additive (#599). For a
    // type with a new name, two variants that are one shape are the same
    // type, as for a field (`SameVariant`).
    const limits = constraintsShift(
      oldEntry.p,
      newEntry.p,
      renamedType ? (old, variant) => oneShape(old, variant, shapes) : 'byType',
    );
    if (limits) {
      changes.push({
        ...at(classifyParamChange('param-constraints-changed', name, limits.tightened), loc),
        ...constraintsSides(limits),
        details: limits.details,
      });
    }

    // The media type the value is serialized in (`Parameter.contentType`,
    // or the one an unread `content` map declares) moved: between `schema`
    // and `content`, or between two essences. Additive only between two JSON
    // media types the parser reads, which encode the value alike.
    const reencoded = parameterContentTypeShift(oldEntry.p, newEntry.p);
    if (reencoded) {
      const jsonOnBothSides = jsonEncodedOnBothSides(oldEntry.p, newEntry.p);
      changes.push({
        ...at(classifyParamChange('param-content-type-changed', name, jsonOnBothSides), loc),
        ...reencoded,
      });
    }

    const serialization = serializationShift(oldEntry.p, newEntry.p, loc, shapes);
    if (serialization) {
      changes.push({ ...at(classifyParamChange('param-serialization-changed', name), loc), ...serialization });
    }

    if (oldEntry.p.required !== newEntry.p.required) {
      changes.push(at(classifyParamChange('param-required-changed', name, newEntry.p.required), loc));
    }

    const defaults = defaultShift(oldEntry.p, newEntry.p);
    if (defaults) {
      const required = loc === 'path' || (oldEntry.p.required && newEntry.p.required);
      changes.push({ ...at(classifyParamChange('param-default-changed', name, required), loc), ...defaults });
    }

    const deprecation = deprecationFlip(oldEntry.p, newEntry.p);
    if (deprecation) {
      changes.push({
        ...at(classifyParamChange('param-deprecated-changed', name), loc),
        ...deprecation,
        details: deprecationDetails(deprecation.newDeprecated),
      });
    }

    // The text an emitter writes beside the parameter (`descriptionShift`).
    const description = descriptionShift(oldEntry.p, newEntry.p);
    if (description) {
      changes.push({ ...at(classifyParamChange('param-description-changed', name), loc), ...description });
    }
  }

  return changes;
}
