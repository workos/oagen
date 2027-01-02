import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

const string = { type: 'string' };
const strings = { items: string };

/** The documents of workos/oagen#1067: `POST /pets` takes or returns a `Pet` with `tags`. */
function spec(tags: unknown, side: 'request' | 'response', openapi: string) {
  const content = { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } };
  const post = {
    operationId: 'createPet',
    ...(side === 'request' && { requestBody: { required: true, content } }),
    responses: { 200: { description: 'OK', ...(side === 'response' && { content }) } },
  };
  const Pet = { type: 'object', required: ['name'], properties: { name: string, tags } };
  return {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas: { Pet } },
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-1067-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Run `oagen diff` and give the exit code with the changes of the report. */
async function diff(old: unknown, next: unknown, wire: boolean) {
  const file = (name: string, contents: unknown) => {
    const path = join(dir, name + '.json');
    writeFileSync(path, JSON.stringify(contents));
    return path;
  };
  const log = vi.mocked(console.log);
  log.mockClear();
  const failure = await diffCommand({ old: file('old', old), new: file('new', next), wire }).catch((error) => error);
  return { exit: failure.exitCode, changes: JSON.parse(log.mock.calls[0][0]).changes };
}

describe.each(['3.1.0', '3.0.3'])('oagen diff on a length-limited array (OpenAPI %s, #1067)', (openapi) => {
  it.each<[string, object]>([
    ['maxItems: 0', { type: 'array', maxItems: 0 }],
    ['a oneOf branch with maxItems: 0', { type: 'array', oneOf: [{ ...strings, minItems: 1 }, { maxItems: 0 }] }],
    [
      'typed anyOf branches',
      {
        anyOf: [
          { type: 'array', ...strings },
          { type: 'array', maxItems: 0 },
        ],
      },
    ],
    [
      'an anyOf branch with a prefix and maxItems: 1',
      { type: 'array', anyOf: [strings, { prefixItems: [string], maxItems: 1 }] },
    ],
  ])('exits 0 when unevaluatedItems: false comes or goes beside %s', async (_name, tags) => {
    for (const side of ['request', 'response'] as const) {
      const old = spec(tags, side, openapi);
      const next = spec({ ...tags, unevaluatedItems: false }, side, openapi);
      for (const wire of [false, true]) {
        expect(await diff(old, next, wire)).toEqual({ exit: 0, changes: [] });
        expect(await diff(next, old, wire)).toEqual({ exit: 0, changes: [] });
      }
    }
  });

  // One edit brings the rule with a limit or a prefix. The IR carries the limit that each branch
  // writes and no prefix of a branch or of a member, so the rule stays beside those prefixes. Each
  // edit is breaking.
  it.each<[string, object, object]>([
    [
      'limits in each branch',
      { type: 'array' },
      { type: 'array', anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'x' }] },
    ],
    [
      'a prefix in each branch',
      { type: 'array', maxItems: 2 },
      {
        type: 'array',
        maxItems: 2,
        anyOf: [{ prefixItems: [string, { type: 'integer' }] }, { prefixItems: [{ type: 'integer' }, string] }],
      },
    ],
    [
      'a prefix in an allOf member',
      { type: 'array', maxItems: 1 },
      { type: 'array', maxItems: 1, allOf: [{ prefixItems: [string] }] },
    ],
  ])('exits 2 when one edit brings the rule with %s', async (_name, before, after) => {
    const old = spec(before, 'request', openapi);
    const next = spec({ ...after, unevaluatedItems: false }, 'request', openapi);
    for (const wire of [false, true]) {
      expect((await diff(old, next, wire)).exit).toBe(2);
      expect((await diff(next, old, wire)).exit).toBe(1);
    }
  });

  it('still exits 2 for the rule on an array that can hold an item', async () => {
    const tags = { type: 'array', maxItems: 1 };
    const old = spec(tags, 'request', openapi);
    const next = spec({ ...tags, unevaluatedItems: false }, 'request', openapi);
    for (const wire of [false, true]) {
      expect((await diff(old, next, wire)).exit).toBe(2);
      expect((await diff(next, old, wire)).exit).toBe(1);
    }
  });
});

describe('oagen diff on a maxItems beside a $ref (#1067)', () => {
  const head = { prefixItems: [string] };
  const any = { $ref: '#/components/schemas/Any' };
  /** The document with the two components that the `$ref`s name. */
  function withTargets(tags: unknown, side: 'request' | 'response', openapi: string) {
    const doc = spec(tags, side, openapi);
    return { ...doc, components: { schemas: { ...doc.components.schemas, Any: { description: 'Any value.' } } } };
  }

  it.each<[string, object]>([
    ['a tuple', { type: 'array', ...head, allOf: [{ ...any, maxItems: 1 }] }],
    ['an array', { type: 'array', allOf: [{ ...any, maxItems: 0 }] }],
  ])('reports unevaluatedItems: false in OpenAPI 3.0.3 and not in 3.1.0, on %s', async (_name, tags) => {
    const ruled = { ...tags, unevaluatedItems: false };
    for (const wire of [false, true]) {
      // OAS 3.0 gives the limit beside the $ref no effect, so the rule rejects arrays.
      expect(
        (await diff(withTargets(tags, 'request', '3.0.3'), withTargets(ruled, 'request', '3.0.3'), wire)).exit,
      ).toBe(2);
      expect(
        (await diff(withTargets(ruled, 'request', '3.0.3'), withTargets(tags, 'request', '3.0.3'), wire)).exit,
      ).toBe(1);
      expect(
        (await diff(withTargets(tags, 'response', '3.0.3'), withTargets(ruled, 'response', '3.0.3'), wire)).exit,
      ).toBe(1);
      expect(
        (await diff(withTargets(ruled, 'response', '3.0.3'), withTargets(tags, 'response', '3.0.3'), wire)).exit,
      ).toBe(2);
      for (const side of ['request', 'response'] as const) {
        const old = withTargets(tags, side, '3.1.0');
        const next = withTargets(ruled, side, '3.1.0');
        expect(await diff(old, next, wire)).toEqual({ exit: 0, changes: [] });
        expect(await diff(next, old, wire)).toEqual({ exit: 0, changes: [] });
      }
    }
  });
});

describe('oagen diff on a length limit beside a rule that is a schema (#1067)', () => {
  it.each(['3.1.0', '3.0.3'])('exits 2 when the limit comes and 1 when it goes (OpenAPI %s)', async (openapi) => {
    const tags = { type: 'array', unevaluatedItems: { type: 'integer' } };
    const old = spec(tags, 'request', openapi);
    const next = spec({ ...tags, maxItems: 0 }, 'request', openapi);
    for (const wire of [false, true]) {
      expect((await diff(old, next, wire)).exit).toBe(2);
      expect((await diff(next, old, wire)).exit).toBe(1);
    }
  });

  it('exits 1 in each direction on a response with --sdk', async () => {
    const tags = { type: 'array', unevaluatedItems: { type: 'integer' } };
    const old = spec(tags, 'response', '3.1.0');
    const next = spec({ ...tags, maxItems: 0 }, 'response', '3.1.0');
    expect((await diff(old, next, false)).exit).toBe(1);
    expect((await diff(next, old, false)).exit).toBe(1);
  });
});
