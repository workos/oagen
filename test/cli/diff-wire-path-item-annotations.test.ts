import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

type Doc = Record<string, unknown>;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-path-item-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const ok = { description: 'ok' };

/** `/pets` with `GET` and `POST`. `item` gives the keys of the path item. */
function pets(openapi: string, item: Doc, operation: Doc = {}) {
  const get = { operationId: 'listPets', responses: { 200: ok }, ...operation };
  const post = { operationId: 'createPet', responses: { 201: ok } };
  return { openapi, info: { title: 'Pets', version: '1.0.0' }, paths: { '/pets': { ...item, get, post } } };
}

async function diff(old: Doc, next: Doc, code: number) {
  function file(name: string, contents: Doc) {
    const path = join(dir, name + '.json');
    writeFileSync(path, JSON.stringify(contents));
    return path;
  }
  const log = vi.mocked(console.log);
  log.mockClear();
  await expect(diffCommand({ old: file('old', old), new: file('new', next), wire: true })).rejects.toMatchObject({
    exitCode: code,
  });
  expect(log).toHaveBeenCalledOnce();
  return JSON.parse(log.mock.calls[0][0]);
}

describe.each(['3.1.0', '3.0.3'])('oagen diff with a text of a path item (OpenAPI %s)', (openapi) => {
  it('exits 0 with one entry for the summary of a path item that has two operations', async () => {
    const report = await diff(pets(openapi, { summary: 'Pets' }), pets(openapi, { summary: 'All pets' }), 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      {
        kind: 'documentation-changed',
        classification: 'documentation',
        keyword: 'summary',
        oldPointer: '/paths/~1pets/summary',
        newPointer: '/paths/~1pets/summary',
      },
    ]);
    // The entry is for the path item, not for one of its operations.
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).not.toHaveProperty('operation');
  });

  it('exits 0 with the entry of the path item beside the entry of its operation', async () => {
    const old = pets(openapi, { summary: 'Pets' }, { summary: 'List' });
    const next = pets(openapi, { summary: 'All pets' }, { summary: 'List pets' });
    const report = await diff(old, next, 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 2 });
    expect(report.changes).toMatchObject([
      { operation: 'GET /pets', keyword: 'summary', newPointer: '/paths/~1pets/get/summary' },
      { keyword: 'summary', oldPointer: '/paths/~1pets/summary', newPointer: '/paths/~1pets/summary' },
    ]);
    expect(report.changes[1]).not.toHaveProperty('operation');
  });

  it('exits 0 with the pointers of a parameter and of a server of the path item', async () => {
    const item = (text: string) => ({
      parameters: [{ name: 'q', in: 'query', description: text, schema: { type: 'string' } }],
      servers: [{ url: 'https://api.example.com', description: text }],
    });
    const report = await diff(pets(openapi, item('a')), pets(openapi, item('b')), 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 2 });
    expect(report.changes.map((change: Doc) => [change.operation, change.keyword, change.newPointer])).toEqual([
      [undefined, 'description', '/paths/~1pets/servers/0/description'],
      [undefined, 'description', '/paths/~1pets/parameters/0/description'],
    ]);
  });
});

it('exits 0 with one entry and no operation for a parameter of the path item of a webhook', async () => {
  const hook = (description: string) => ({
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1.0.0' },
    paths: {},
    webhooks: {
      petChanged: {
        parameters: [{ name: 'X-Trace', in: 'header', description, schema: { type: 'string' } }],
        post: { operationId: 'petChanged', responses: { 204: ok } },
        put: { operationId: 'petReplaced', responses: { 204: ok } },
      },
    },
  });
  const report = await diff(hook('a'), hook('b'), 0);
  const at = '/webhooks/petChanged/parameters/0/description';
  expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
  expect(report.changes).toMatchObject([{ keyword: 'description', oldPointer: at, newPointer: at }]);
  expect(report.changes).toHaveLength(1);
  expect(report.changes[0]).not.toHaveProperty('operation');
});
