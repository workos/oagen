import type { ApiSpec, Operation, Webhook } from '../ir/types.js';
import { foldHeaderName, parameterKey } from '../ir/parameter-key.js';
import type { CallbackParent } from './types.js';
import type { Source } from './schema-pointers.js';

export interface Endpoint {
  node: Operation | Webhook;
  /** The path item at the place where the document declares it. */
  site: Source;
  /** The path item behind its reference. */
  item: Source;
  method: Source;
  parameters: Map<string, Source>;
}

export function callbackKey(callback: CallbackParent): string[] {
  return [callback.name, callback.expression, callback.httpMethod];
}

/** Give a key to each parameter of a path item, in the order of its list.
 * `declared` holds each entry of the list behind its reference. Two
 * parameters with one key are one parameter in the two documents: the key
 * is the location and the name, and a header name is case-insensitive. A
 * path parameter has the key of its slot in `template`, as in the
 * compatibility check, so a new name in the template is the same
 * parameter. An entry with no usable name or location is no parameter for
 * the parser. Such entries pair with each other by position.
 *
 * The documentation verdict and the located entries of a path item pair
 * its parameters with this one function. */
export function pathItemParameterKeys(declared: unknown[], template = '') {
  const slots = Array.from(template.matchAll(/\{([^{}]+)\}/g), (match) => match[1]);
  let rest = 0;
  return declared.map((entry) => {
    const { name, in: location } = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    const usable = location === 'path' || location === 'query' || location === 'cookie' || location === 'header';
    if (typeof name !== 'string' || !usable) return `#${rest++}`;
    const slot = location === 'path' ? slots.indexOf(name) : -1;
    return slot < 0 ? parameterKey(location, name) : `path:#${slot + 1}`;
  });
}

/** Match the parser's parameter override order, including inherited
 * parameters and case-insensitive header names. */
function parameters(item: Source, method: Source) {
  const result = new Map<string, Source>();
  for (const site of [item, method]) {
    for (const [, entry] of site.at('parameters')?.entries() ?? []) {
      const param = entry.resolve();
      const name = param.at('name')?.value;
      const loc = param.at('in')?.value;
      if (typeof name !== 'string') continue;
      if (loc === 'path' || loc === 'query' || loc === 'cookie' || loc === 'header') {
        result.set(parameterKey(loc, name), param);
      }
    }
  }
  return result;
}

/** Index only operations the parser actually read. Keep callback path
 * segments distinct, even if a runtime expression contains a delimiter. */
export function endpoints(spec: ApiSpec, root: Source) {
  const index = new Map<string, Endpoint>();
  function add(node: Operation | Webhook, path: Source | undefined, key: string[]) {
    const item = path?.resolve();
    const method = item?.at(node.httpMethod);
    if (!path || !item || !method) return;
    index.set(JSON.stringify(key), { node, site: path, item, method, parameters: parameters(item, method) });
    for (const callback of node.callbacks ?? []) {
      const site = method.at('callbacks', callback.name)?.resolve().at(callback.expression);
      add(callback, site, [...key, ...callbackKey(callback)]);
    }
  }
  for (const service of spec.services) {
    for (const op of service.operations) {
      add(op, root.at('paths', op.path), ['paths', service.name, op.name]);
    }
  }
  for (const hook of spec.webhooks ?? []) {
    add(hook, root.at('webhooks', hook.name), ['webhooks', hook.name, hook.httpMethod]);
  }
  return index;
}

export function responseAt(method: Source, key?: string | number) {
  if (key === undefined) return undefined;
  const responses = method.at('responses');
  const exact = responses?.at(key);
  if (exact || typeof key !== 'string' || !/^[1-5]XX$/i.test(key)) return exact?.resolve();
  // Range keys are uppercased in the IR. A pointer must use the original key.
  return responses
    ?.entries()
    .find(([name]) => name.toUpperCase() === key.toUpperCase())?.[1]
    .resolve();
}

export function headerAt(response: Source | undefined, name: string) {
  const headers = response?.at('headers');
  const match = headers?.at(name) ?? headers?.entries().find(([k]) => foldHeaderName(k) === foldHeaderName(name))?.[1];
  return match?.resolve();
}
