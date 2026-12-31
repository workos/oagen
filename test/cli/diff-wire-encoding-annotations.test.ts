import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

type Doc = Record<string, unknown>;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-1072-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** The documents of #1072: the part `photo` declares the header `X-Trace`. */
function upload(header: Doc, openapi: string, webhook = false) {
  const schema = { type: 'object', properties: { photo: { type: 'string', format: 'binary' } } };
  const encoding = { photo: { contentType: 'image/png', headers: { 'X-Trace': header } } };
  const requestBody = { required: true, content: { 'multipart/form-data': { schema, encoding } } };
  const operation = { operationId: 'uploadPhoto', requestBody, responses: { 204: { description: 'ok' } } };
  const petId = { name: 'petId', in: 'path', required: true, schema: { type: 'string' } };
  const paths = webhook ? {} : { '/pets/{petId}/photo': { put: { ...operation, parameters: [petId] } } };
  const webhooks = webhook ? { photoUploaded: { post: operation } } : undefined;
  return { openapi, info: { title: 'Pets', version: '1.0.0' }, paths, webhooks };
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

const header = { description: 'Trace id.', schema: { type: 'string' } };
const request = '/paths/~1pets~1{petId}~1photo/put/requestBody';
const trace = (site: string) => `${site}/content/multipart~1form-data/encoding/photo/headers/X-Trace`;

describe.each(['3.1.0', '3.0.3'])('oagen diff with an encoding header (%s)', (openapi) => {
  it('exits 0 and counts a description edit as documentation (#1072)', async () => {
    const edited = { ...header, description: 'The trace id.' };
    const report = await diff(upload(header, openapi), upload(edited, openapi), 0);
    const at = `${trace(request)}/description`;
    expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      {
        kind: 'documentation-changed',
        operation: 'PUT /pets/{petId}/photo',
        classification: 'documentation',
        keyword: 'description',
        oldPointer: at,
        newPointer: at,
      },
    ]);
    expect(report.changes).toHaveLength(1);
  });

  it('exits 2 with one breaking entry for a new type of the header', async () => {
    const report = await diff(upload(header, openapi), upload({ ...header, schema: { type: 'integer' } }, openapi), 2);
    const at = `${trace(request)}/schema/type`;
    expect(report.summary).toMatchObject({ breaking: 1, additive: 0, documentation: 0 });
    expect(report.changes).toMatchObject([
      { kind: 'request-body-changed', classification: 'breaking', keyword: 'type', oldPointer: at, newPointer: at },
    ]);
    expect(report.changes).toHaveLength(1);
  });
});

it('exits 0 and counts the edit in a webhook payload as documentation', async () => {
  const edited = { ...header, deprecated: true };
  const report = await diff(upload(header, '3.1.0', true), upload(edited, '3.1.0', true), 0);
  expect(report.summary).toMatchObject({ breaking: 0, additive: 0, documentation: 1 });
  expect(report.changes).toMatchObject([
    {
      kind: 'documentation-changed',
      operation: 'webhook photoUploaded POST',
      classification: 'documentation',
      keyword: 'deprecated',
      newPointer: `${trace('/webhooks/photoUploaded/post/requestBody')}/deprecated`,
    },
  ]);
  expect(report.changes[0]).not.toHaveProperty('oldPointer');
});
