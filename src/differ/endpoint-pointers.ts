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

/** List the parameters that a path item or an operation declares, by
 * location and name. A header name is case-insensitive. */
export function declaredParameters(site: Source) {
  const result = new Map<string, Source>();
  for (const [, entry] of site.at('parameters')?.entries() ?? []) {
    const param = entry.resolve();
    const name = param.at('name')?.value;
    const loc = param.at('in')?.value;
    if (typeof name !== 'string') continue;
    if (loc === 'path' || loc === 'query' || loc === 'cookie' || loc === 'header') {
      result.set(parameterKey(loc, name), param);
    }
  }
  return result;
}

/** Match the parser's parameter override order, including inherited
 * parameters and case-insensitive header names. */
function parameters(item: Source, method: Source) {
  return new Map([...declaredParameters(item), ...declaredParameters(method)]);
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
