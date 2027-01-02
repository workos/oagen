import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

const string = { type: 'string' };

/** `POST /pets` takes a `Pet` with `tags`. */
function spec(tags: unknown, openapi: string) {
  const content = { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } };
  const post = {
    operationId: 'createPet',
    requestBody: { required: true, content },
    responses: { 200: { description: 'OK' } },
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
  dir = mkdtempSync(join(tmpdir(), 'oagen-union-limits-'));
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

describe.each(['3.1.0', '3.0.3'])('oagen diff on a union of limits (OpenAPI %s, #1067)', (openapi) => {
  const plain = { type: 'array' };
  const empty = { type: 'array', anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'None' }] };

  it('exits 2 for a limit that each branch writes, with --sdk and without it', async () => {
    const old = spec(plain, openapi);
    const next = spec(empty, openapi);
    for (const wire of [false, true]) {
      expect((await diff(old, next, wire)).exit).toBe(2);
      expect((await diff(next, old, wire)).exit).toBe(1);
    }
    // The SDK report names the limit, as for a `maxItems` on the schema.
    const { changes } = await diff(old, next, false);
    expect(changes).toMatchObject([
      {
        kind: 'model-modified',
        name: 'Pet',
        classification: 'breaking',
        fieldChanges: [
          {
            kind: 'field-constraints-changed',
            fieldName: 'tags',
            classification: 'breaking',
            details: 'maxItems <unset> → 0',
          },
        ],
      },
    ]);
  });

  it('exits 0 between the union and the limit written on the schema', async () => {
    const written = spec({ type: 'array', maxItems: 0 }, openapi);
    for (const wire of [false, true]) {
      expect(await diff(spec(empty, openapi), written, wire)).toEqual({ exit: 0, changes: [] });
      expect(await diff(written, spec(empty, openapi), wire)).toEqual({ exit: 0, changes: [] });
    }
  });

  it('exits 0 for a union with a branch that writes no limit', async () => {
    const open = spec({ type: 'array', anyOf: [{ maxItems: 0 }, { title: 'Open' }] }, openapi);
    for (const wire of [false, true]) {
      expect(await diff(spec(plain, openapi), open, wire)).toEqual({ exit: 0, changes: [] });
      expect(await diff(open, spec(plain, openapi), wire)).toEqual({ exit: 0, changes: [] });
    }
  });
});
