import type { ApiSpec } from '../ir/types.js';
import type { SchemaSources } from '../ir/declared-schema.js';
import { parameterKey } from '../ir/parameter-key.js';
import { toPascalCase } from '../utils/naming.js';
import { callbackKey, endpoints, headerAt, responseAt, type Endpoint } from './endpoint-pointers.js';
import { contentEntries, pairContentEntries, type ContentEntry } from './operations.js';
import { typeRefsEqual } from './models.js';
import { pairMediaTypeBodies, requestBodyBodies } from './media-types.js';
import { schemaPointers, Source } from './schema-pointers.js';
import { catchAllFields, indices } from './source-indices.js';
import type {
  CallbackModified,
  Change,
  FieldChange,
  OperationModified,
  ServerChange,
  SourcePointers,
  VariantChange,
  WebhookModified,
} from './types.js';

function index(spec: ApiSpec, { doc, componentNames, arrayTypes, nullVariants }: SchemaSources) {
  const root = new Source(doc, nullVariants);
  const sites = endpoints(spec, root);
  const schemas = schemaPointers(spec, root, componentNames, sites, arrayTypes);
  const enums = new Map(spec.enums.map((e) => [e.name, new Map(e.values.map((v) => [v.name, v.value]))]));
  const services = new Map<string, Source>();
  for (const [, tag] of root.at('tags')?.entries() ?? []) {
    const name = tag.at('name')?.value;
    if (typeof name !== 'string') continue;
    const key = toPascalCase(name);
    if (!services.has(key) || !services.get(key)?.at('description')) services.set(key, tag);
  }
  for (const service of spec.services) {
    if (services.has(service.name)) continue;
    const first = service.operations[0];
    const site = first && sites.get(JSON.stringify(['paths', service.name, first.name]));
    if (site) services.set(service.name, site.method);
  }
  return { root, sites, schemas, services, enums };
}

function pointers(before?: Source, after?: Source): SourcePointers {
  return {
    ...(before && { oldPointer: before.pointer }),
    ...(after && { newPointer: after.pointer }),
  };
}

function locate(change: SourcePointers & { kind: string }, before?: Source, after?: Source) {
  Object.assign(
    change,
    pointers(change.kind.endsWith('-added') ? undefined : before, change.kind.endsWith('-removed') ? undefined : after),
  );
}

function fields(changes: FieldChange[], before?: Source, after?: Source) {
  for (const field of changes) {
    const catchAll = catchAllFields.get(field);
    locate(field, before?.field(field.fieldName, catchAll?.old), after?.field(field.fieldName, catchAll?.new));
  }
}

function variant(site: Source | undefined, change: VariantChange, index?: number) {
  const schema = site?.resolve();
  if (change.kind === 'discriminator-changed') return schema?.at('discriminator') ?? schema;
  if (change.kind === 'composition-changed') return schema?.at('oneOf') ?? schema?.at('anyOf') ?? schema;
  if (index === undefined) return undefined;
  const types = schema?.at('type');
  if (Array.isArray(types?.value)) return types?.entries().filter(([, t]) => t.value !== 'null')[index]?.[1];
  return schema?.variants()[index] ?? schema;
}

/** Enum values can come from enum[] or a union of const schemas.
 * Compare the wire value, since nulls need not survive IR extraction. */
function enumMember(
  site: Source | undefined,
  value: string | number | undefined,
  seen = new Set<unknown>(),
): Source | undefined {
  const schema = site?.resolve();
  if (value === undefined || !schema || seen.has(schema.value)) return undefined;
  seen.add(schema.value);
  const member = schema
    .at('enum')
    ?.entries()
    .find(([, v]) => v.value === value);
  if (member) return member[1];
  if (schema.at('const')?.value === value) return schema;
  for (const child of [
    ...schema.variants(),
    ...(schema
      .at('allOf')
      ?.entries()
      .map(([, v]) => v) ?? []),
  ]) {
    const found = enumMember(child, value, seen);
    if (found) return found;
  }
  return undefined;
}

export function servers(root: Source, site?: Endpoint) {
  for (const source of [site?.method, site?.item, root]) {
    const list = source?.at('servers');
    if (!Array.isArray(list?.value)) continue;
    const valid = list
      ?.entries()
      .map(([, server]) => server)
      .filter((server) => {
        const url = server.at('url')?.value;
        return typeof url === 'string' && url.length > 0;
      });
    if (valid?.length) return valid;
  }
  return [];
}

export function server(change: ServerChange, oldList: Source[], newList: Source[]) {
  const position = indices(change);
  const before = oldList[position?.old ?? 0];
  const after = newList[position?.new ?? 0];
  locate(change, before, after);
  if (change.kind !== 'server-modified') return;
  for (const part of change.variableChanges) {
    const variable = (site?: Source) => {
      const node = site?.at('variables', part.variableName);
      if (part.kind === 'variable-default-changed') return node?.at('default');
      if (part.value !== undefined)
        return node
          ?.at('enum')
          ?.entries()
          .find(([, v]) => String(v.value) === part.value)?.[1];
      return part.kind.startsWith('variable-enum-') ? node?.at('enum') : node;
    };
    locate(part, variable(before), variable(after));
  }
}

function endpointKey(change: Extract<Change, { operationName: string } | { httpMethod: string }>) {
  const key =
    'serviceName' in change
      ? ['paths', change.serviceName, change.operationName]
      : 'webhookName' in change
        ? ['webhooks', change.webhookName, change.webhookMethod]
        : ['webhooks', change.name, change.httpMethod];
  if ('expression' in change) {
    for (const parent of change.parents ?? []) key.push(...callbackKey(parent));
    key.push(...callbackKey(change));
  }
  return JSON.stringify(key);
}

function request(change: OperationModified | WebhookModified | CallbackModified, before: Endpoint, after: Endpoint) {
  for (const part of change.paramChanges) {
    const key = parameterKey(part.paramLocation ?? 'query', part.paramName);
    locate(part, before.parameters.get(key), after.parameters.get(key));
  }
  const oldBody = before.method.at('requestBody')?.resolve();
  const newBody = after.method.at('requestBody')?.resolve();
  if (
    change.requestBodyChanged ||
    (change.kind === 'operation-modified' && (change.requestBodyRequiredChanged || change.requestBodyEncodingChanged))
  ) {
    change.requestBodyPointers = pointers(oldBody, newBody);
  }
  if (change.requestBodyContentTypeChange) {
    Object.assign(change.requestBodyContentTypeChange, pointers(oldBody, newBody));
    const encodings = change.requestBodyContentTypeChange.encodingChanges;
    if (encodings?.length) {
      const { pairs } = pairMediaTypeBodies(requestBodyBodies(before.node), requestBodyBodies(after.node));
      for (const part of encodings) {
        const encoding = (body: Source | undefined, mediaType?: string) => {
          const source = mediaType && body ? body.at('content', mediaType, 'encoding', part.property) : undefined;
          return part.headerName === undefined ? source : headerAt(source, part.headerName);
        };
        const prior = pairs.find(([, entry]) => entry.mediaType === part.mediaType)?.[0];
        Object.assign(part, pointers(encoding(oldBody, prior?.mediaType), encoding(newBody, part.mediaType)));
      }
    }
  }
  if (change.kind !== 'operation-modified' && change.responsesChanged) {
    change.responsePointers = pointers(before.method.at('responses'), after.method.at('responses'));
  }
}

/** The aggregate errorsChanged and fallbackResponsesChanged flags have
 * no nested entries. Recover the changed keys by the same body type
 * comparison as classifyKeyedResponsesChange. */
function otherResponses(before: Endpoint, after: Endpoint, oldEntries: ContentEntry[], newEntries: ContentEntry[]) {
  const keyed = (entries: ContentEntry[]) =>
    new Map(
      entries.filter((e) => e.key.startsWith('error:') || e.fallback).map((e) => [e.statusCode ?? e.fallback!, e]),
    );
  const old = keyed(oldEntries);
  const next = keyed(newEntries);
  const result: Record<string, SourcePointers> = {};
  for (const key of new Set([...old.keys(), ...next.keys()])) {
    const a = old.get(key);
    const b = next.get(key);
    if (a && b && (a.type && b.type ? typeRefsEqual(a.type, b.type) : a.type === b.type)) continue;
    result[key] = pointers(a && responseAt(before.method, key), b && responseAt(after.method, key));
  }
  return result;
}

function responses(change: OperationModified, before: Endpoint, after: Endpoint) {
  if (!('path' in before.node) || !('path' in after.node)) return;
  const oldEntries = contentEntries(before.node);
  const newEntries = contentEntries(after.node);
  const oldResponse = responseAt(before.method, before.node.responseStatusCode);
  const newResponse = responseAt(after.method, after.node.responseStatusCode);
  if (change.responseChanged || change.responseStatusCodeChanged) {
    change.responsePointers = pointers(oldResponse, newResponse);
  }
  if (change.errorsChanged || change.fallbackResponsesChanged) {
    change.responseEntryPointers = otherResponses(before, after, oldEntries, newEntries);
  }
  if (change.envelopeFieldChanges) {
    const envelope = (site: Source | undefined, entries: typeof oldEntries) => {
      const body = entries.find((e) => e.isPrimary)?.bodies.find((b) => b.own);
      return body && site?.at('content', body.mediaType, 'schema');
    };
    fields(change.envelopeFieldChanges, envelope(oldResponse, oldEntries), envelope(newResponse, newEntries));
  }
  // A lone success response can move to another status code. Removed
  // headers carry their old code, paired changes carry their new one.
  const pairs = pairContentEntries(oldEntries, newEntries);
  for (const part of [...change.responseContentTypeChanges, ...change.responseHeaderChanges]) {
    const key = part.statusCode ?? part.fallback;
    const entry = newEntries.find((e) => (e.statusCode ?? e.fallback) === key);
    const old = entry && pairs.get(entry);
    const oldKey = old?.statusCode ?? old?.fallback ?? key;
    const previous = responseAt(before.method, oldKey);
    const current = responseAt(after.method, key);
    if ('headerName' in part) {
      locate(part, headerAt(previous, part.oldName ?? part.headerName), headerAt(current, part.headerName));
    } else {
      Object.assign(part, pointers(previous, current));
    }
  }
}

/** Resolve names after parsing has finalized the IR, and before behavior
 * changes mirror their owners. The approval vocabulary uses only existing
 * identity keys, never source positions. */
export function attachSourcePointers(
  changes: Change[],
  oldSpec: ApiSpec,
  newSpec: ApiSpec,
  documents: { old: SchemaSources; new: SchemaSources },
) {
  if (!changes.length) return;
  const old = index(oldSpec, documents.old);
  const next = index(newSpec, documents.new);
  for (const change of changes) {
    switch (change.kind) {
      case 'model-renamed':
      case 'enum-renamed':
        locate(change, old.schemas.get(change.oldName), next.schemas.get(change.newName));
        break;
      case 'model-added':
      case 'model-removed':
      case 'model-modified':
      case 'enum-added':
      case 'enum-removed':
      case 'enum-modified': {
        const before = old.schemas.get(change.name);
        const after = next.schemas.get(change.name);
        locate(change, before, after);
        if (change.kind === 'model-modified') {
          fields(change.fieldChanges, before, after);
          for (const part of change.variantChanges ?? []) {
            const pos = indices(part);
            locate(part, variant(before, part, pos?.old), variant(after, part, pos?.new));
          }
        }
        if (change.kind === 'enum-modified') {
          for (const part of change.valueChanges) {
            locate(
              part,
              enumMember(before, old.enums.get(change.name)?.get(part.valueName)),
              enumMember(after, next.enums.get(change.name)?.get(part.valueName)),
            );
          }
        }
        break;
      }
      case 'service-added':
      case 'service-removed':
      case 'service-modified':
        locate(change, old.services.get(change.name), next.services.get(change.name));
        break;
      case 'security-changed':
        locate(change, old.root.at('security'), next.root.at('security'));
        break;
      case 'security-scheme-added':
      case 'security-scheme-removed':
      case 'security-scheme-modified':
        locate(
          change,
          old.root.at('components', 'securitySchemes', change.schemeName),
          next.root.at('components', 'securitySchemes', change.schemeName),
        );
        break;
      case 'server-added':
      case 'server-removed':
      case 'server-modified':
      case 'base-url-changed':
        server(change, servers(old.root), servers(next.root));
        break;
      default: {
        const key = endpointKey(change);
        const before = old.sites.get(key);
        const after = next.sites.get(key);
        locate(change, before?.method, after?.method);
        if (!before || !after || !('paramChanges' in change)) break;
        request(change, before, after);
        if (change.kind === 'operation-modified') {
          responses(change, before, after);
          for (const part of change.serverChanges) server(part, servers(old.root, before), servers(next.root, after));
        }
      }
    }
  }
}
