import { isDeepStrictEqual as equal } from 'node:util';
import { pathItemChange, wireDetails, withoutCopies } from './wire-details.js';
import { parameterKey } from '../ir/parameter-key.js';
import { pathItemParameterKeys } from './endpoint-pointers.js';
import { NAMED_SCHEMA_MAPS, SCHEMA_KEYWORDS, SCHEMA_LIST_KEYWORDS } from '../utils/schema-shape.js';
import type { ApiSpec, Operation, Webhook } from '../ir/types.js';
import { compatibleCredentials, diffAuthSchemes, sameCredentials, scopesInUse } from './auth.js';
import { effectiveServerChanges } from './operations.js';
import { pairedServers } from './servers.js';
import { securityEqual, securitySatisfied } from './security.js';
import type { SecuritySchemeChange, ServerChange } from './types.js';
import { contentVerdict, pairedMediaTypes, parameterVerdict, type Side, type Verdict } from './wire-content.js';
import { responseChanges, responseHeaders } from './wire-responses.js';
import { defaultShift } from './classify.js';
import { unpairedParts } from './form-encoding.js';
import {
  DECLARATION_LISTS,
  DECLARATION_MAPS,
  NESTED_DECLARATIONS,
  hasDefaultEntries,
  isAnnotation,
  isTextEntry,
  namesDeclaration,
  pairsByUrl,
} from './wire-keywords.js';
import { object, resolve, type WireObject } from './wire-schema.js';

export interface WireSpec {
  doc: WireObject;
  spec: ApiSpec;
  /** Read the form encodings of an isolated request body edit. */
  readContent?: (doc: WireObject, body: unknown) => Operation['requestBodyContents'];
}

interface Endpoint extends WireSpec {
  operation: string;
  /** The place of the path item in its document. The operations of one
   * path item have one place. */
  place: string;
  pathItem: WireObject;
  raw: WireObject;
  node: Operation | Webhook;
  inbound: boolean;
}

export type WireChange = { keyword?: string; oldPointer?: string; newPointer?: string } & (
  | (SecuritySchemeChange & { operation?: string })
  | { kind: 'documentation-changed'; operation?: string; classification: 'documentation' }
  | ({ operation: string } & (
      | ServerChange
      | ReturnType<typeof responseChanges>[number]
      | {
          kind:
            | 'operation-added'
            | 'operation-removed'
            | 'request-body-changed'
            | 'security-changed'
            | 'parameter-changed';
          parameter?: string;
          classification: 'breaking' | 'additive';
        }
    ))
);

const placeholder = /\{([^{}]+)\}/g;

/** Use the parser's operation inventory and effective server/security
 * settings. Read bodies at those same sites in the overlaid document,
 * before SDK extraction can rename or fold their schemas. */
function endpoints({ doc, spec }: WireSpec) {
  const entries = new Map<string, Endpoint>();
  function add(node: Operation | Webhook, item: unknown, at: string[], identity: string[], label: string) {
    const pathItem = object(resolve(doc, item));
    const raw = object(pathItem[node.httpMethod]);
    const key = JSON.stringify(identity);
    if (entries.has(key)) throw new Error(`Ambiguous wire operation: ${label}`);
    const place = JSON.stringify(at);
    entries.set(key, { doc, spec, operation: label, place, pathItem, raw, node, inbound: !('path' in node) });
    for (const callback of node.callbacks ?? []) {
      const expressions = object(resolve(doc, object(raw.callbacks)[callback.name]));
      const { name, expression, httpMethod } = callback;
      add(
        callback,
        expressions[expression],
        [...identity, name, expression],
        [...identity, name, expression, httpMethod],
        `${label} callback ${name} ${httpMethod.toUpperCase()} ${expression}`,
      );
    }
  }
  for (const service of spec.services) {
    for (const op of service.operations) {
      add(
        op,
        object(doc.paths)[op.path],
        ['paths', op.path],
        ['paths', op.httpMethod, op.path.replace(placeholder, '{}')],
        `${op.httpMethod.toUpperCase()} ${op.path}`,
      );
    }
  }
  for (const hook of spec.webhooks ?? []) {
    add(
      hook,
      object(doc.webhooks)[hook.name],
      ['webhooks', hook.name],
      ['webhooks', hook.httpMethod, hook.name],
      `webhook ${hook.name} ${hook.httpMethod.toUpperCase()}`,
    );
  }
  return entries;
}

/** A path parameter names a slot in the URL. Match slots in template
 * order even when the parameter declarations themselves are reordered. */
function parameters({ doc, node, pathItem, raw }: Endpoint) {
  const slots = 'path' in node ? Array.from(node.path.matchAll(placeholder), (m) => m[1]) : [];
  const params = new Map<string, WireObject>();
  for (const site of [pathItem, raw]) {
    if (!Array.isArray(site.parameters)) continue;
    for (const value of site.parameters) {
      const param = object(resolve(doc, value));
      const { name, in: location } = param;
      if (typeof name !== 'string') continue;
      if (location !== 'path' && location !== 'header' && location !== 'query' && location !== 'cookie') continue;
      if (location === 'header' && /^(accept|content-type|authorization)$/i.test(name)) continue;
      const slot = location === 'path' ? slots.indexOf(name) : -1;
      const key = slot < 0 ? parameterKey(location, name) : `path:#${slot + 1}`;
      // Operation parameters override path-level parameters by location and name.
      params.set(key, param);
    }
  }
  return params;
}

function bodyVerdict(a: Endpoint, b: Endpoint, side: Side): Verdict {
  const oldBody = object(resolve(a.doc, a.raw.requestBody));
  const newBody = object(resolve(b.doc, b.raw.requestBody));
  const oldRequired = oldBody.required === true;
  const newRequired = newBody.required === true;
  if (side === 'request' ? !oldRequired && newRequired : oldRequired && !newRequired) return 'breaking';
  const verdict = contentVerdict(
    a.doc,
    oldBody.content,
    b.doc,
    newBody.content,
    side === 'response' ? 'payload' : side,
    a.node.requestBodyContents,
    b.node.requestBodyContents,
  );
  return verdict ?? (oldRequired !== newRequired ? 'additive' : undefined);
}

/** Compare annotations at paired sites. A property called "description"
 * or "x-id" is a schema, never the annotation itself. Stay within each
 * operation and compare shared component annotations once per document.
 * Follow the keywords of `wire-keywords.ts`, as the located entries do. */
function documentationChanged(docs: [WireObject, WireObject], before: WireObject, after: WireObject, sent = false) {
  // For a value that the API sends, follow references and read defaults.
  const annotationDocs = sent ? docs : undefined;
  const visited = new Map<object, Set<object>>();
  // Reuse the absent side of a pair so cycles through a newly introduced
  // schema can be recognized by the visited check.
  const absent: WireObject = {};
  function changed(a: WireObject, b: WireObject, schema = false): boolean {
    const seen = visited.get(a) ?? new Set<object>();
    if (seen.has(b)) return false;
    seen.add(b);
    visited.set(a, seen);
    if (annotationDocs) {
      // Follow references without folding allOf. Each member can carry
      // its own annotation, even when a later member has another default.
      a = object(resolve(annotationDocs[0], a));
      b = object(resolve(annotationDocs[1], b));
      if (schema && defaultShift(a, b)) return true;
    }
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const left = a[key];
      const right = b[key];
      if (annotationDocs && schema) {
        // Follow only schema-valued keywords. A new or removed member may
        // contribute a default even if its entire list is absent on one side.
        if (SCHEMA_LIST_KEYWORDS.has(key) || NAMED_SCHEMA_MAPS.has(key)) {
          const oldEntries = (left ?? absent) as WireObject;
          const newEntries = (right ?? absent) as WireObject;
          for (const name of new Set([...Object.keys(oldEntries), ...Object.keys(newEntries)])) {
            const oldChild = Object.hasOwn(oldEntries, name) ? object(oldEntries[name]) : absent;
            const newChild = Object.hasOwn(newEntries, name) ? object(newEntries[name]) : absent;
            if (changed(oldChild, newChild, true)) return true;
          }
        } else if (SCHEMA_KEYWORDS.has(key) && changed(object(left ?? absent), object(right ?? absent), true)) {
          return true;
        }
        continue;
      }
      if (annotationDocs && key === 'headers') {
        const next = responseHeaders(b);
        for (const [name, header] of responseHeaders(a)) {
          if (next.has(name) && changed(object(header), object(next.get(name)))) return true;
        }
      } else if (isAnnotation(key)) {
        if (!annotationDocs && !equal(left, right)) return true;
      } else {
        // An absent `encoding` map is an empty map, and an absent entry of
        // it is an empty entry, as in the compatibility check. The entry
        // of a part that only one document declares has no counterpart.
        const implied = hasDefaultEntries(key) ? absent : undefined;
        const from = left ?? implied;
        const to = right ?? implied;
        if (!from || !to || typeof from !== 'object' || typeof to !== 'object') continue;
        if (key === 'content' && !schema) {
          for (const [oldMedia, newMedia] of pairedMediaTypes(from, to)) {
            if (changed(oldMedia.media, newMedia.media)) return true;
          }
        } else if (pairsByUrl(key)) {
          const [oldServers, newServers] = [from as WireObject, to as WireObject];
          for (const [i, j] of pairedServers(from, to)) {
            if (changed(object(oldServers[i]), object(newServers[j]))) return true;
          }
        } else if (DECLARATION_MAPS.has(key) || DECLARATION_LISTS.has(key)) {
          // Follow no other array. A key of a Security Requirement Object
          // is a scheme name. The value of enum, const and default is data,
          // also when an object in it has a key such as "description".
          const [oldEntries, newEntries] = [from as WireObject, to as WireObject];
          const names = implied ? new Set([...Object.keys(from), ...Object.keys(to)]) : Object.keys(from);
          let unpaired: Set<string> | undefined;
          const counterpart = (name: string) => {
            if (!implied) return undefined;
            unpaired ??= unpairedParts(
              { document: docs[0], schema: a.schema },
              { document: docs[1], schema: b.schema },
            );
            return unpaired.has(name) ? undefined : implied;
          };
          // A key that names no declaration is an annotation of the map
          // object, such as an extension of `flows`. One document can have it.
          for (const name of new Set([...Object.keys(from), ...Object.keys(to)])) {
            if (namesDeclaration(key, name) || !isAnnotation(name)) continue;
            if (!annotationDocs && !equal(oldEntries[name], newEntries[name])) return true;
          }
          for (const name of names) {
            if (!namesDeclaration(key, name)) continue;
            const oldEntry = Object.hasOwn(oldEntries, name) ? oldEntries[name] : counterpart(name);
            const newEntry = Object.hasOwn(newEntries, name) ? newEntries[name] : counterpart(name);
            if (oldEntry === undefined || newEntry === undefined) continue;
            // The value of a text entry is the text, such as the description
            // of a scope. A name that one document has is no text edit.
            if (isTextEntry(key, oldEntry, newEntry)) {
              if (!annotationDocs && !equal(oldEntry, newEntry)) return true;
              continue;
            }
            if (changed(object(oldEntry), object(newEntry), schema)) return true;
          }
        } else if (NESTED_DECLARATIONS.has(key)) {
          if (changed(object(from), object(to), schema || key === 'schema')) return true;
        }
      }
    }
    return false;
  }
  return changed(before, after);
}

function requirements(endpoint: Endpoint) {
  return endpoint.node.security ?? endpoint.spec.security ?? [];
}

function credentials(endpoint: Endpoint, aliases: Map<string, string>) {
  return requirements(endpoint).map((set) =>
    set.map(({ schemeName, scopes }) => ({ schemeName: aliases.get(schemeName) ?? schemeName, scopes })),
  );
}

/** Check only alternatives the endpoint actually uses. A renamed scheme
 * can accept every old credential while adding another flow. */
function credentialsAccepted(presented: Endpoint, required: Endpoint) {
  return securitySatisfied(requirements(required), requirements(presented), (from, to, scopes) => {
    const a = presented.spec.auth?.find((scheme) => scheme.schemeName === from);
    const b = required.spec.auth?.find((scheme) => scheme.schemeName === to);
    return a && b ? compatibleCredentials(a, b, scopes) : from === to;
  });
}

function compare(
  a: Endpoint,
  b: Endpoint,
  changes: WireChange[],
  oldNames: Map<string, string>,
  newNames: Map<string, string>,
) {
  const { operation, inbound } = b;
  const side = inbound ? 'response' : 'request';
  const oldSecurity = credentials(a, oldNames);
  const newSecurity = credentials(b, newNames);
  if (!securityEqual(oldSecurity, newSecurity)) {
    const accepted = inbound ? credentialsAccepted(b, a) : credentialsAccepted(a, b);
    changes.push({ kind: 'security-changed', operation, classification: accepted ? 'additive' : 'breaking' });
  }
  if ('path' in a.node && 'path' in b.node) {
    const oldServers = a.node.servers ?? a.spec.servers ?? [];
    const newServers = b.node.servers ?? b.spec.servers ?? [];
    // Preserve each server's identity for its paired source indices.
    for (const change of effectiveServerChanges(oldServers, newServers))
      changes.push(Object.assign(change, { operation }));
  }

  const oldParams = parameters(a);
  const newParams = parameters(b);
  for (const parameter of new Set([...oldParams.keys(), ...newParams.keys()])) {
    const before = oldParams.get(parameter);
    const after = newParams.get(parameter);
    const classification =
      before && after
        ? parameterVerdict(a.doc, before, b.doc, after, inbound ? 'payload' : 'request')
        : !after || (!inbound && after.required === true)
          ? 'breaking'
          : 'additive';
    if (classification) changes.push({ kind: 'parameter-changed', operation, parameter, classification });
  }
  const body = bodyVerdict(a, b, side);
  if (body) changes.push({ kind: 'request-body-changed', operation, classification: body });
  for (const change of responseChanges(
    a.doc,
    a.raw.responses,
    b.doc,
    b.raw.responses,
    inbound ? 'request' : 'response',
  )) {
    changes.push({ ...change, operation });
  }
  // For webhooks and callbacks the API sends the request. Match its
  // parameters by location and name, as in the compatibility pass above.
  const sentByApi = (endpoint: Endpoint, params: Map<string, WireObject>) =>
    inbound
      ? { requestBody: endpoint.raw.requestBody, parameters: Object.fromEntries(params) }
      : { responses: endpoint.raw.responses };
  const docs: [WireObject, WireObject] = [a.doc, b.doc];
  // The path item has its own verdict (`pathItemChanges`).
  if (
    documentationChanged(docs, a.raw, b.raw) ||
    documentationChanged(docs, sentByApi(a, oldParams), sentByApi(b, newParams), true)
  ) {
    changes.push({ kind: 'documentation-changed', operation, classification: 'documentation' });
  }
}

/** Tell if a parameter of a path item has another annotation in the new
 * document. Pair the parameters by location and name, as the located
 * entries pair them (`pathItemParameterKeys`). The walk of the path item
 * pairs its `parameters` list by position. That walk does not see an edit
 * of a parameter that also has a new position: two parameters can change
 * places while each text stays at its position. Compare the entries as the
 * documents declare them: the document has the edits of a component. */
function pathParametersChanged(a: Endpoint, b: Endpoint) {
  const declared = ({ doc, node, pathItem }: Endpoint) => {
    const list: unknown[] = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
    const keys = pathItemParameterKeys(
      list.map((entry) => resolve(doc, entry)),
      'path' in node ? node.path : undefined,
    );
    return new Map(keys.map((key, i) => [key, object(list[i])]));
  };
  const next = declared(b);
  for (const [key, param] of declared(a)) {
    const other = next.get(key);
    if (other && documentationChanged([a.doc, b.doc], param, other)) return true;
  }
  return false;
}

/** Give one documentation verdict to each pair of path items. A path item
 * can have many operations, so its verdict has no operation. Its
 * `summary`, `description`, extensions, `parameters` and `servers` are then
 * one change, not one change for each operation. */
function pathItemChanges(oldOps: Map<string, Endpoint>, newOps: Map<string, Endpoint>) {
  const changes: WireChange[] = [];
  const compared = new Set<string>();
  for (const [key, a] of oldOps) {
    const b = newOps.get(key);
    const pair = b && JSON.stringify([a.place, b.place]);
    if (!b || !pair || compared.has(pair)) continue;
    compared.add(pair);
    if (documentationChanged([a.doc, b.doc], a.pathItem, b.pathItem) || pathParametersChanged(a, b)) {
      changes.push(pathItemChange(b.operation));
    }
  }
  return changes;
}

/** One verdict per changed HTTP site, separate from SDK symbols and
 * source-compatibility approvals. Documentation never changes the exit code. */
export function diffWire(before: WireSpec, after: WireSpec, detailed = false) {
  const oldOps = endpoints(before);
  const newOps = endpoints(after);
  const inUse = scopesInUse(after.spec);
  // Match names across the two documents by the credential a caller
  // presents. Compare scopes and alternatives after resolving those names.
  const oldSchemes = before.spec.auth ?? [];
  function names(spec: ApiSpec, scopes: Map<string, Set<string>>) {
    const result = new Map<string, string>();
    for (const scheme of spec.auth ?? []) {
      const match = oldSchemes.find((old) => sameCredentials(old, scheme, scopes.get(scheme.schemeName)));
      if (match) result.set(scheme.schemeName, match.schemeName);
    }
    return result;
  }
  const oldNames = names(before.spec, scopesInUse(before.spec));
  const newNames = names(after.spec, inUse);
  const changes: WireChange[] = diffAuthSchemes(before.spec, after.spec).filter(
    (c) => inUse.has(c.schemeName) && !newNames.has(c.schemeName),
  );
  // An unmatched, modified definition already has its own verdict. A
  // requirement that kept its name still refers to the same scheme, even
  // if that name used to be an alias of another definition.
  for (const change of changes) {
    if (change.kind !== 'security-scheme-modified') continue;
    const previous = oldNames.get(change.schemeName);
    if (previous) newNames.set(change.schemeName, previous);
  }
  for (const [key, a] of oldOps) {
    const b = newOps.get(key);
    if (b) compare(a, b, changes, oldNames, newNames);
    else changes.push({ kind: 'operation-removed', operation: a.operation, classification: 'breaking' });
  }
  for (const [key, b] of newOps) {
    if (!oldOps.has(key)) changes.push({ kind: 'operation-added', operation: b.operation, classification: 'additive' });
  }
  const documented = documentationChanged([before.doc, after.doc], before.doc, after.doc);
  if (documented) {
    changes.push({ kind: 'documentation-changed', classification: 'documentation' });
  }
  changes.push(...pathItemChanges(oldOps, newOps));

  const results = detailed
    ? withoutCopies(changes.flatMap(wireDetails(before, after, oldOps, newOps, documented)))
    : changes;
  const summary = { breaking: 0, additive: 0, documentation: 0 };
  for (const change of results) summary[change.classification]++;
  // Approvals may name the declared operationId. Use the old declaration
  // only for removals, never a generated SDK name or a stale alias.
  const operationIds = new Map<string, string>();
  if (detailed) {
    for (const site of new Map([...oldOps, ...newOps]).values()) {
      const id = site.raw.operationId;
      if (typeof id === 'string') operationIds.set(site.operation, id);
    }
  }
  return {
    mode: 'wire',
    oldVersion: before.spec.version,
    newVersion: after.spec.version,
    changes: results,
    summary,
    ...(detailed && { operationIds }),
  };
}
