import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

type Doc = Record<string, unknown>;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-oauth-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** `GET /pets` needs the scope `read` of the OAuth2 scheme `petAuth`. */
function pets(openapi: string, scopes: Doc, flows: Doc = {}, tokenUrl = 'https://auth.example.com/token') {
  const petAuth = { type: 'oauth2', flows: { clientCredentials: { tokenUrl, scopes }, ...flows } };
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    security: [{ petAuth: ['read'] }],
    paths: { '/pets': { get: { operationId: 'listPets', responses: { 200: { description: 'ok' } } } } },
    components: { securitySchemes: { petAuth } },
  };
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

const flows = '/components/securitySchemes/petAuth/flows';
const read = `${flows}/clientCredentials/scopes/read`;

describe.each(['3.1.0', '3.0.3'])('oagen diff with a text of an OAuth2 scheme (OpenAPI %s)', (openapi) => {
  it('exits 0 with one entry for a new description of a scope', async () => {
    const old = pets(openapi, { read: 'Read pets.', write: 'Write pets.' });
    const next = pets(openapi, { read: 'Read your pets.', write: 'Write pets.' });
    const report = await diff(old, next, 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      {
        kind: 'documentation-changed',
        classification: 'documentation',
        keyword: 'scopes',
        oldPointer: read,
        newPointer: read,
      },
    ]);
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).not.toHaveProperty('operation');
  });

  it('exits 0 with one entry for a new value of an extension of `flows`', async () => {
    const report = await diff(
      pets(openapi, { read: 'Read.' }, { 'x-note': 'a' }),
      pets(openapi, { read: 'Read.' }, { 'x-note': 'b' }),
      0,
    );
    const at = `${flows}/x-note`;
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      { kind: 'documentation-changed', keyword: 'x-note', oldPointer: at, newPointer: at },
    ]);
    expect(report.changes).toHaveLength(1);
  });

  it('exits 0 with no entry for a scope that only the new document has', async () => {
    const report = await diff(pets(openapi, { read: 'Read.' }), pets(openapi, { read: 'Read.', write: 'Write.' }), 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 0 });
    expect(report.changes).toEqual([]);
  });

  it('exits 2 with the text entry beside the entries of a new token URL', async () => {
    const old = pets(openapi, { read: 'Read pets.' });
    const next = pets(openapi, { read: 'Read your pets.' }, {}, 'https://login.example.com/token');
    const report = await diff(old, next, 2);
    expect(report.summary).toMatchObject({ breaking: 1, additive: 1, documentation: 1 });
    expect(report.changes.map((change: Doc) => [change.kind, change.classification, change.keyword])).toEqual([
      ['security-scheme-modified', 'breaking', 'tokenUrl'],
      ['security-scheme-modified', 'additive', 'scopes'],
      ['documentation-changed', 'documentation', 'scopes'],
    ]);
  });
});
