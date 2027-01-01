import type { ServerEntry } from '../ir/types.js';
import { readServerEntry, resolveServerUrl } from '../ir/server-url.js';

/** A `servers` entry as written in the OpenAPI document; narrowed field by field. */
export interface RawServerObject {
  url?: unknown;
  description?: unknown;
  variables?: unknown;
}

/** What the document's `servers` list contributes to `ApiSpec`. */
export interface ExtractedServers {
  /** One entry per server that has a URL, in document order; `undefined` when there is none. */
  servers: ServerEntry[] | undefined;
  /** The first server's URL with its variables' defaults filled in, or `''` without a server. */
  baseUrl: string;
}

/**
 * Convert the document's `servers` list into `ApiSpec.servers` and
 * `ApiSpec.baseUrl`.
 *
 * `ServerEntry.url` stays as written — placeholders included — so an emitter
 * can offer the variables; `baseUrl` is `servers[0]` resolved with
 * `resolveServerUrl`, which fills each `{name}` with the variable's `default`
 * (OpenAPI requires one). The list itself is normalised by
 * `extractServerList`, the same way a Path Item's or an Operation's is.
 *
 * A document that writes OpenAPI's default server out (`servers: [{ url:
 * '/' }]`) is carried as written — `servers: [{ url: '/' }]`, `baseUrl: '/'`
 * — while one that declares none has `servers` absent and `baseUrl: ''`. The
 * two mean the same thing, and everywhere server lists are compared they are
 * read as one: `isDefaultServerList` for `Operation.servers`,
 * `serversOrDefault` and `baseUrlBeyondDefault` in the differ, all in
 * `ir/server-url.ts` (#291).
 */
export function extractServers(rawServers: unknown): ExtractedServers {
  const servers = extractServerList(rawServers, 'the document');
  const baseUrl = servers ? resolveServerUrl(servers[0]).url : '';
  return { servers, baseUrl };
}

/**
 * Normalise a `servers` list — the document's, a Path Item's or an
 * Operation's — into `ServerEntry[]`, or `undefined` when it declares nothing
 * usable. All three levels go through here so they come out identical: the
 * same handling of non-object entries, blank URLs, `variables` and
 * prototype-named keys, and the same warnings, each naming `context` ("the
 * document", "path item /pets", "operation listPets").
 *
 * A non-array, an empty list, and a list whose entries are all unusable (not
 * an object, no `url`, or an empty `url`) all yield `undefined`. OpenAPI gives
 * `servers: []` no meaning as an override — only the document-level default
 * of `/` is defined for an empty list — so at path and operation level
 * `undefined` means "inherit".
 *
 * Server variables are the same shape in OpenAPI 3.0 and 3.1. Every server is
 * checked, not only the first, because an emitter may resolve any of them,
 * and each problem is reported once with an `[oagen] Warning:`:
 *
 * - A variable without a usable `default` has no IR representation
 *   (`ServerVariable.default` is required) and is omitted; its placeholder
 *   stays in the URL.
 * - A placeholder that names no declared variable stays in the URL.
 * - A `default` outside the variable's `enum` is kept as written.
 *
 * A declared variable the URL never mentions is kept without comment; it is
 * harmless and an emitter may still expose it. `default` and `enum` entries
 * are strings; a number or boolean (YAML reads `default: 8443` as a number)
 * is carried as its text, anything else is ignored. An empty `enum`, which
 * the specification forbids, is treated as undeclared.
 */
export function extractServerList(rawServers: unknown, context: string): ServerEntry[] | undefined {
  if (!Array.isArray(rawServers)) return undefined;
  const servers: ServerEntry[] = [];
  for (const raw of rawServers) {
    const entry = buildServerEntry(raw, context);
    if (entry) servers.push(entry);
  }
  return servers.length > 0 ? servers : undefined;
}

function buildServerEntry(raw: unknown, context: string): ServerEntry | undefined {
  // One reading of a Server Object for the parser and the differ.
  const entry = readServerEntry(raw);
  if (!entry) return undefined;
  const { url } = entry;
  const declared = isRecord(raw) && isRecord(raw.variables) ? raw.variables : {};
  const variables = entry.variables ?? {};
  for (const name of Object.keys(declared)) {
    // The reading omits a variable that has no usable default.
    if (!Object.hasOwn(variables, name)) {
      console.warn(
        `[oagen] Warning: Server variable "${name}" of "${url}" on ${context} has no default (a string is required) and is omitted; its placeholder stays in the URL`,
      );
      continue;
    }
    const { default: defaultValue, enum: enumValues } = variables[name];
    if (enumValues && !enumValues.includes(defaultValue)) {
      console.warn(
        `[oagen] Warning: Server variable "${name}" of "${url}" on ${context} defaults to "${defaultValue}", which is not one of its enum values (${enumValues.join(', ')}); kept as written`,
      );
    }
  }

  for (const name of resolveServerUrl(entry).unresolved) {
    // A declared variable that was omitted above has already been reported.
    if (Object.hasOwn(declared, name)) continue;
    console.warn(
      `[oagen] Warning: Server URL "${url}" on ${context} uses {${name}} but declares no such variable; the placeholder stays in the URL`,
    );
  }
  return entry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
