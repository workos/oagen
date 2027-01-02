import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

type Doc = Record<string, unknown>;
const size = (value: string) => ({ type: 'string', default: value });
const list = (items: unknown) => ({ type: 'array', items });
const map = (values: unknown) => ({ type: 'object', additionalProperties: values });
const ok = { 204: { description: 'OK' } };
const post = (tags: unknown, required = true) => ({
  '/pets': {
    post: {
      operationId: 'createPet',
      requestBody: {
        content: {
          'application/json': {
            schema: { type: 'object', ...(required && { required: ['tags'] }), properties: { tags } },
          },
        },
      },
      responses: ok,
    },
  },
});
const query = (schema: unknown, required: boolean) => ({
  '/pets': {
    get: { operationId: 'listPets', parameters: [{ name: 'tags', in: 'query', required, schema }], responses: ok },
  },
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-1066-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe.each(['3.0.3', '3.1.0'])('oagen diff with a default on request items or map values (%s, #1066)', (openapi) => {
  async function diff(old: Doc, next: Doc, code: number, wire = true) {
    function file(name: string, paths: Doc) {
      const path = join(dir, name + '.json');
      writeFileSync(path, JSON.stringify({ openapi, info: { title: 'Pets', version: '1' }, paths }));
      return path;
    }
    const log = vi.mocked(console.log);
    log.mockClear();
    await expect(diffCommand({ old: file('old', old), new: file('new', next), wire })).rejects.toMatchObject({
      exitCode: code,
    });
    return JSON.parse(log.mock.calls[0][0]);
  }

  it.each([
    ['required array items', (value: string) => post(list(size(value)))],
    ['optional array items', (value: string) => post(list(size(value)), false)],
    ['map values', (value: string) => post(map(size(value)))],
    ['items of a required query parameter', (value: string) => query(list(size(value)), true)],
    ['items of an optional query parameter', (value: string) => query(list(size(value)), false)],
  ])('exits 0 for %s in each direction and mode', async (_, paths) => {
    for (const [old, next] of [
      [paths('small'), paths('large')],
      [paths('large'), paths('small')],
    ]) {
      expect((await diff(old, next, 0)).changes).toEqual([]);
      expect((await diff(old, next, 0, false)).changes).toEqual([]);
    }
  });

  it('exits 2 for the default of an optional field inside the items', async () => {
    const paths = (value: string) => post(list({ type: 'object', properties: { size: size(value) } }));
    const pointer =
      '/paths/~1pets/post/requestBody/content/application~1json/schema/properties/tags/items/properties/size/default';
    expect((await diff(paths('small'), paths('large'), 2)).changes).toMatchObject([
      { kind: 'request-body-changed', classification: 'breaking', keyword: 'default', oldPointer: pointer },
    ]);
  });
});
