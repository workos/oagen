import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

type Doc = Record<string, unknown>;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-servers-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** `GET /pets` with more keys for the document and for the operation. */
function pets(openapi: string, root: Doc, operation: Doc = {}) {
  const get = { operationId: 'listPets', responses: { 200: { description: 'ok' } }, ...operation };
  return { openapi, info: { title: 'Pets', version: '1.0.0' }, paths: { '/pets': { get } }, ...root };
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

const server = (url: string, description: string, rest: Doc = {}) => ({ url, description, ...rest });
const api = 'https://api.example.com';
const eu = 'https://eu.example.com';

describe.each(['3.1.0', '3.0.3'])('oagen diff with a text of a server (OpenAPI %s)', (openapi) => {
  it('exits 0 with the pointer of the description of a server of the document', async () => {
    const list = (description: string) => ({ servers: [server(api, description)] });
    const report = await diff(pets(openapi, list('a')), pets(openapi, list('b')), 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      {
        kind: 'documentation-changed',
        classification: 'documentation',
        keyword: 'description',
        oldPointer: '/servers/0/description',
        newPointer: '/servers/0/description',
      },
    ]);
    // The entry is for the document, not for one operation.
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).not.toHaveProperty('operation');
  });

  it('exits 0 with the pointer of the description of a server of an operation', async () => {
    const list = (description: string) => ({ servers: [server(api, 'Production'), server(eu, description)] });
    const report = await diff(pets(openapi, {}, list('a')), pets(openapi, {}, list('b')), 0);
    const at = '/paths/~1pets/get/servers/1/description';
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      { kind: 'documentation-changed', operation: 'GET /pets', keyword: 'description', oldPointer: at, newPointer: at },
    ]);
    expect(report.changes).toHaveLength(1);
  });

  it('exits 0 with one entry for the description of a server variable', async () => {
    const list = (description: string) => ({
      servers: [{ url: 'https://{region}.example.com', variables: { region: { default: 'us', description } } }],
    });
    const report = await diff(pets(openapi, list('a')), pets(openapi, list('b')), 0);
    const at = '/servers/0/variables/region/description';
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      {
        kind: 'documentation-changed',
        classification: 'documentation',
        keyword: 'description',
        oldPointer: at,
        newPointer: at,
      },
    ]);
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).not.toHaveProperty('operation');
  });

  it('exits 0 with no entry for servers in a new order after the first server', async () => {
    const first = server(api, 'Production');
    const old = pets(openapi, { servers: [first, server(eu, 'Europe'), server('https://us.example.com', 'America')] });
    const next = pets(openapi, { servers: [first, server('https://us.example.com', 'America'), server(eu, 'Europe')] });
    const report = await diff(old, next, 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 0 });
    expect(report.changes).toEqual([]);
  });

  it('exits 2 with only the security entry for a scheme with the name `description`', async () => {
    const flow = { tokenUrl: 'https://auth.example.com/token', scopes: { read: 'Read.', write: 'Write.' } };
    const secured = (scopes: string[]) => ({
      security: [{ description: scopes }],
      components: { securitySchemes: { description: { type: 'oauth2', flows: { clientCredentials: flow } } } },
    });
    const report = await diff(pets(openapi, secured(['read'])), pets(openapi, secured(['read', 'write'])), 2);
    expect(report.summary).toMatchObject({ breaking: 1, additive: 0, documentation: 0 });
    expect(report.changes).toMatchObject([
      { kind: 'security-changed', operation: 'GET /pets', classification: 'breaking', keyword: 'security' },
    ]);
    expect(report.changes).toHaveLength(1);
  });

  it('exits 0 with no entry for an object in the `enum` of a component schema', async () => {
    const listed = (description: string) => ({ components: { schemas: { Pet: { enum: [{ description }] } } } });
    const report = await diff(pets(openapi, listed('a')), pets(openapi, listed('b')), 0);
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 0 });
    expect(report.changes).toEqual([]);
  });
});
