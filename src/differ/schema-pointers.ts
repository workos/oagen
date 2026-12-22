import { unescapePointerFragment } from '@redocly/openapi-core';
import type { ApiSpec, TypeRef } from '../ir/types.js';
import { isCatchAllField } from '../ir/body-field.js';
import { cleanSchemaName, toPascalCase } from '../utils/naming.js';
import { contentEntries } from './operations.js';
import { requestBodyBodies } from './media-types.js';
import { locatedParams, paramKey } from './params.js';
import { endpoints, headerAt, responseAt } from './endpoint-pointers.js';

/** A location in the bundled document. A missing key has no pointer, even
 * when the IR supplies a default for it. */
export class Source {
  constructor(
    readonly document: Record<string, unknown>,
    private readonly nullVariants?: WeakSet<object>,
    readonly value: unknown = document,
    readonly pointer = '',
  ) {}

  at(...keys: (string | number)[]): Source | undefined {
    let { value, pointer } = this;
    for (const key of keys) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
      value = (value as Record<string, unknown>)[key];
      pointer += '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1');
    }
    return new Source(this.document, this.nullVariants, value, pointer);
  }

  entries(): [string, Source][] {
    if (!this.value || typeof this.value !== 'object') return [];
    return Object.keys(this.value).map((k) => [k, this.at(k)!]);
  }

  /** One hop keeps siblings on intermediate references visible. */
  target(): Source | undefined {
    const ref = this.at('$ref')?.value;
    if (typeof ref !== 'string' || !ref.startsWith('#/')) return;
    return new Source(this.document, this.nullVariants).at(...ref.slice(2).split('/').map(unescapePointerFragment));
  }

  resolve(): Source {
    const seen = new Set<unknown>();
    let node = new Source(this.document, this.nullVariants, this.value, this.pointer);
    while (!seen.has(node.value)) {
      seen.add(node.value);
      const target = node.target();
      if (!target) break;
      node = target;
    }
    return node;
  }

  variants(): Source[] {
    const node = this.resolve();
    const variants = node.at('oneOf') ?? node.at('anyOf');
    return (
      variants
        ?.entries()
        .map(([, v]) => v)
        .filter((v) => {
          if (!this.nullVariants) return v.resolve().at('type')?.value !== 'null';
          return !v.value || typeof v.value !== 'object' || !this.nullVariants.has(v.value);
        }) ?? []
    );
  }

  /** An array component may wrap its declaration in allOf or a
   * single non-null union branch. Keep those positions in the path. */
  arraySource(seen = new Set<unknown>()): Source | undefined {
    const node = this.resolve();
    if (seen.has(node.value)) return;
    seen.add(node.value);
    if (node.at('items') || node.at('prefixItems')) return node;
    for (const [, member] of node.at('allOf')?.entries() ?? []) {
      const array = member.arraySource(seen);
      if (array) return array;
    }
    const branches = node.variants();
    if (branches.length === 1) return branches[0].arraySource(seen);
    return undefined;
  }

  /** Read a property where it was declared, including inherited fields. */
  field(name: string, catchAll?: boolean, seen = new Set<unknown>()): Source | undefined {
    const node = this.resolve();
    if (seen.has(node.value)) return;
    seen.add(node.value);
    // A declared property and the catch-all can both be named additionalProperties.
    // Name-only lookups prefer the declared property when both exist.
    const property = catchAll ? undefined : node.at('properties', name);
    const own = property ?? (catchAll !== false && name === 'additionalProperties' ? node.at(name) : undefined);
    if (own) return own;
    const members =
      node
        .at('allOf')
        ?.entries()
        .map(([, v]) => v) ?? [];
    for (const member of [...members, ...node.variants()]) {
      const inherited = member.field(name, catchAll, seen);
      if (inherited) return inherited;
    }
    return undefined;
  }
}

/** Follow settled IR names and source schemas together. A component takes
 * precedence over any of its uses. Reused inline types keep the first
 * declaration seen, even when a recursive reference leads back to it. */
export function schemaPointers(
  spec: ApiSpec,
  root: Source,
  componentNames?: ReadonlyMap<string, string>,
  sites = endpoints(spec, root),
  arrayTypes?: ReadonlyMap<string, TypeRef>,
) {
  const models = new Map(spec.models.map((m) => [m.name, m]));
  const enums = new Map(spec.enums.map((e) => [e.name, e]));
  const sources = new Map<string, Source>();
  const queue: string[] = [];
  function remember(name: string, source: Source) {
    if (sources.has(name)) return;
    sources.set(name, source);
    queue.push(name);
  }
  for (const [key, source] of root.at('components', 'schemas')?.entries() ?? []) {
    const name = componentNames?.get(key) ?? cleanSchemaName(toPascalCase(key));
    if (models.has(name) || enums.has(name)) remember(name, source);
  }
  function walk(ref: TypeRef | undefined, source: Source | undefined) {
    if (!ref || !source) return;
    const node = source.resolve();
    switch (ref.kind) {
      case 'model':
      case 'enum':
        remember(ref.name, node);
        break;
      case 'nullable':
        // Only a single non-null branch is a nullable wrapper. For
        // (Cat | Dog | null), the inner union still needs both branches.
        const branches = node.variants();
        walk(ref.inner, branches.length === 1 ? branches[0] : node);
        break;
      case 'array': {
        const array = node.arraySource();
        const items = array?.at('items');
        const tail = array?.at('unevaluatedItems');
        // arraysWithItems can reuse the declaration as a synthetic items.
        walk(ref.items, tail && tail.value === items?.value ? tail : items);
        ref.prefixItems?.forEach((type, i) => walk(type, array?.at('prefixItems', i)));
        break;
      }
      case 'map': {
        // Follow mapValueSchema: a boolean, including a reference to one,
        // leaves the value type to the first pattern in document order.
        const additional = node.at('additionalProperties');
        const resolved = additional?.resolve().value;
        const value =
          resolved && typeof resolved === 'object'
            ? Object.keys(resolved).length > 0
              ? additional
              : undefined
            : (node.at('patternProperties')?.entries()[0]?.[1] ?? additional);
        walk(ref.valueType, value);
        break;
      }
      case 'union':
        walkVariants(ref.variants, node);
    }
  }
  function walkVariants(refs: TypeRef[], node: Source) {
    const entries = node.variants();
    for (const [i, ref] of refs.entries())
      walk(ref, entries[i] ?? (Array.isArray(node.at('type')?.value) ? node : undefined));
  }
  // Standalone array components have no model to seed the traversal.
  for (const [key, ref] of arrayTypes ?? []) walk(ref, root.at('components', 'schemas', key));
  for (const { node, method, parameters } of sites.values()) {
    for (const { loc, p } of locatedParams(node)) {
      const site = parameters.get(paramKey(loc, p.name));
      walk(p.type, p.contentType ? site?.at('content', p.contentType, 'schema') : site?.at('schema'));
    }
    const body = method.at('requestBody')?.resolve();
    for (const entry of requestBodyBodies(node)) walk(entry.type, body?.at('content', entry.mediaType, 'schema'));
    if (!('path' in node)) continue;
    for (const response of contentEntries(node)) {
      const site = responseAt(method, response.statusCode ?? response.fallback);
      for (const entry of response.bodies) {
        let schema = site?.at('content', entry.mediaType, 'schema');
        if (response.isPrimary && entry.own && node.pagination?.dataPath) {
          for (const field of node.pagination.envelopeFields ?? []) walk(field.type, schema?.field(field.name));
          for (const key of node.pagination.dataPath.split('.')) schema = schema?.field(key);
        }
        walk(entry.type, schema);
      }
      for (const header of response.headers) {
        const headerSite = headerAt(site, header.name);
        walk(
          header.type,
          header.contentType ? headerSite?.at('content', header.contentType, 'schema') : headerSite?.at('schema'),
        );
      }
    }
  }
  for (const name of queue) {
    const model = models.get(name);
    const site = sources.get(name)!.resolve();
    if (!model) continue;
    for (const field of model.fields) {
      const catchAll = isCatchAllField(field);
      const type = catchAll && field.type.kind === 'map' ? field.type.valueType : field.type;
      walk(type, site.field(field.name, catchAll));
    }
    if (model.variants) walkVariants(model.variants, site);
  }
  return sources;
}
