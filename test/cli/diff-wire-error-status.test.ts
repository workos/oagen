import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import type { DiffConfig } from '../../src/differ/types.js';

type Doc = Record<string, unknown>;
const operation = 'GET /pets';
const at = '/paths/~1pets/get/responses/';
const text = { type: 'string' };
const message = (type: string) => ({ type: 'object', required: ['message'], properties: { message: { type } } });
const response = (schema: unknown, headers?: Doc) => ({
  description: 'Response',
  content: { 'application/json': { schema } },
  ...(headers && { headers }),
});
const problem = response(message('string'));
const other = response(message('integer'));
const base = { 200: response({ type: 'array', items: text }), 400: problem };
const pets = (responses: Doc, components?: Doc) => ({
  paths: { '/pets': { get: { operationId: 'listPets', responses } } },
  ...(components && { components }),
});
const added = (status: string, classification: string) => ({
  kind: 'response-added',
  operation,
  status,
  classification,
  keyword: 'responses',
  newPointer: at + status,
  approval: null,
});
const removed = (status: string, classification: string) => ({
  kind: 'response-removed',
  operation,
  status,
  classification,
  keyword: 'responses',
  oldPointer: at + status,
  approval: null,
});

afterEach(() => vi.restoreAllMocks());

async function run(
  before: Doc,
  after: Doc,
  exitCode: number,
  options: { openapi?: string; wire?: boolean; diff?: DiffConfig } = {},
) {
  const { openapi = '3.1.0', wire = true, diff } = options;
  const dir = mkdtempSync(join(tmpdir(), 'oagen-968-'));
  function write(name: string, content: Doc) {
    const file = join(dir, name + '.json');
    writeFileSync(file, JSON.stringify({ openapi, info: { title: 'Pets', version: '1.0.0' }, ...content }));
    return file;
  }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  log.mockClear();
  try {
    await expect(
      diffCommand({ old: write('old', before), new: write('new', after), wire, diff }),
    ).rejects.toMatchObject({ exitCode });
    expect(log).toHaveBeenCalledTimes(1);
    return JSON.parse(log.mock.calls[0][0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.each(['3.0.3', '3.1.0'])('a new error status with --wire (#968, %s)', (openapi) => {
  it.each(['503', '404', '5XX', '4XX'])('reports a new %s as additive, as its removal is', async (status) => {
    const before = pets(base);
    const after = pets({ ...base, [status]: problem });
    const forward = await run(before, after, 1, { openapi });
    expect(forward.changes).toEqual([added(status, 'additive')]);
    expect(forward.summary).toMatchObject({ breaking: 0, additive: 1 });
    const reverse = await run(after, before, 1, { openapi });
    expect(reverse.changes).toEqual([removed(status, 'additive')]);
  });

  it('compares a 503 beside a listed 500 with the body that the 500 handler reads', async () => {
    const before = pets({ ...base, 500: problem });
    const same = await run(before, pets({ ...base, 500: problem, 503: problem }), 1, { openapi });
    expect(same.changes).toEqual([added('503', 'additive')]);

    const after = pets({ ...base, 500: problem, 503: other });
    const report = await run(before, after, 2, { openapi });
    expect(report.changes).toEqual([added('503', 'breaking')]);
    expect(report.summary).toMatchObject({ breaking: 1, additive: 0, unapprovedBreaking: 1 });
    const reverse = await run(after, before, 1, { openapi });
    expect(reverse.changes).toEqual([removed('503', 'additive')]);

    const reason = 'No client reads the body of a 503.';
    const wireAllow = [
      { operation: 'listPets', kind: 'response-added', pointer: at + '503', oldPointer: null, reason },
    ];
    const approved = await run(before, after, 1, { openapi, diff: { wireAllow } });
    expect(approved.changes).toEqual([{ ...added('503', 'breaking'), approval: { index: 0, reason } }]);
  });

  it('compares a 404 beside the listed 400 with the headers that the 400 handler reads', async () => {
    const limit = { 'X-Rate-Limit': { schema: { type: 'integer' } } };
    const before = pets({ 200: base[200], 400: response(message('string'), limit) });
    const next = (headers?: Doc) =>
      pets({ ...before.paths['/pets'].get.responses, 404: response(message('string'), headers) });
    expect((await run(before, next({ 'x-rate-limit': limit['X-Rate-Limit'] }), 1, { openapi })).changes).toEqual([
      added('404', 'additive'),
    ]);
    expect((await run(before, next(), 2, { openapi })).changes).toEqual([added('404', 'breaking')]);
  });

  it('follows a referenced x00 response and locates a referenced new response', async () => {
    const ref = { $ref: '#/components/responses/Problem' };
    const components = (extra?: Doc) => ({ responses: { Problem: problem, ...extra } });
    const before = pets({ ...base, 500: ref }, components());
    const same = await run(before, pets({ ...base, 500: ref, 503: ref }, components()), 1, { openapi });
    expect(same.changes).toEqual([{ ...added('503', 'additive'), newPointer: '/components/responses/Problem' }]);
    const moved = { $ref: '#/components/responses/Other' };
    const report = await run(before, pets({ ...base, 500: ref, 503: moved }, components({ Other: other })), 2, {
      openapi,
    });
    expect(report.changes).toEqual([{ ...added('503', 'breaking'), newPointer: '/components/responses/Other' }]);
  });

  it('uses a range or a default of the old document before the x00 response', async () => {
    for (const fallback of ['5XX', 'default']) {
      const before = pets({ ...base, 500: other, [fallback]: problem });
      await run(before, pets({ ...base, 500: other, [fallback]: problem, 503: problem }), 0, { openapi });
      const report = await run(before, pets({ ...base, 500: other, [fallback]: problem, 503: other }), 2, { openapi });
      expect(report.changes).toMatchObject([
        { kind: 'response-body-changed', status: '503', classification: 'breaking', keyword: 'type' },
      ]);
    }
  });

  it('keeps a new success or redirect status, and a changed listed error, breaking', async () => {
    const before = pets(base);
    for (const status of ['201', '302', '2XX', '3XX', 'default']) {
      const report = await run(before, pets({ ...base, [status]: base[200] }), 2, { openapi });
      expect(report.changes).toEqual([added(status, 'breaking')]);
    }
    const body = at + '400/content/application~1json/schema/properties/message/type';
    const changed = await run(before, pets({ ...base, 400: other }), 2, { openapi });
    expect(changed.changes).toEqual([
      {
        kind: 'response-body-changed',
        operation,
        status: '400',
        classification: 'breaking',
        keyword: 'type',
        oldPointer: body,
        newPointer: body,
        approval: null,
      },
    ]);
  });

  it('keeps the acknowledgement rule of a callback', async () => {
    const callback = (responses: Doc) => ({
      paths: {
        '/pets': {
          post: {
            operationId: 'createPet',
            responses: { 204: { description: 'Created' } },
            callbacks: { adopted: { '{$request.query.url}': { post: { responses } } } },
          },
        },
      },
    });
    const site = 'POST /pets callback adopted POST {$request.query.url}';
    const before = callback({ 200: problem, 500: problem });
    for (const reply of [problem, other]) {
      const after = callback({ 200: problem, 500: problem, 503: reply });
      const forward = await run(before, after, 1, { openapi });
      expect(forward.changes).toMatchObject([
        { ...added('503', 'additive'), operation: site, newPointer: expect.any(String) },
      ]);
      const reverse = await run(after, before, 2, { openapi });
      expect(reverse.changes).toMatchObject([
        { ...removed('503', 'breaking'), operation: site, oldPointer: expect.any(String) },
      ]);
    }
  });
});

describe('a new error status outside an HTTP operation response (#968)', () => {
  it('keeps the acknowledgement rule of a webhook', async () => {
    const hook = (responses: Doc) => ({ paths: {}, webhooks: { adopted: { post: { responses } } } });
    const site = 'webhook adopted POST';
    const pointer = '/webhooks/adopted/post/responses/503';
    const before = hook({ 200: problem, 500: problem });
    for (const reply of [problem, other]) {
      const after = hook({ 200: problem, 500: problem, 503: reply });
      const forward = await run(before, after, 1);
      expect(forward.changes).toEqual([{ ...added('503', 'additive'), operation: site, newPointer: pointer }]);
      const reverse = await run(after, before, 2);
      expect(reverse.changes).toEqual([{ ...removed('503', 'breaking'), operation: site, oldPointer: pointer }]);
    }
  });

  it('keeps the rule of the SDK comparison', async () => {
    const before = pets(base);
    const after = pets({ ...base, 503: problem });
    const forward = await run(before, after, 1, { wire: false });
    expect(forward.changes).toContainEqual(
      expect.objectContaining({ kind: 'operation-modified', classification: 'additive', errorsChanged: true }),
    );
    const reverse = await run(after, before, 2, { wire: false });
    expect(reverse.changes).toContainEqual(
      expect.objectContaining({ kind: 'operation-modified', classification: 'breaking', errorsChanged: true }),
    );
  });
});
