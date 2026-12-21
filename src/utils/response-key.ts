import type { StatusRange } from '../ir/types.js';

/**
 * What a Responses Object key names. OpenAPI defines four kinds of key:
 * `default`; an HTTP status code, exactly three digits in 100–599; a range,
 * `1XX`–`5XX` in either case; and an `x-` specification extension. The
 * whole key decides, never a numeric prefix: `6XX`, `4XXX`, `20X`, `600`,
 * `099` and `200 ` are `unrecognized`, like `error` or `Default`.
 */
export type ResponseKey =
  | { kind: 'status'; code: number }
  | { kind: 'range'; range: StatusRange }
  | { kind: 'default' }
  | { kind: 'extension' }
  | { kind: 'unrecognized' };

/**
 * Classify a Responses Object key. Every reader of a Responses Object —
 * an operation's responses, the const prefixes it reserves, a webhook's
 * responses — goes through here, so a key is a status code in one place or
 * in none.
 */
export function classifyResponseKey(key: string): ResponseKey {
  if (key === 'default') return { kind: 'default' };
  if (key.startsWith('x-')) return { kind: 'extension' };
  if (/^[1-5]\d{2}$/.test(key)) return { kind: 'status', code: Number(key) };
  if (/^[1-5]XX$/i.test(key)) return { kind: 'range', range: key.toUpperCase() as StatusRange };
  return { kind: 'unrecognized' };
}
