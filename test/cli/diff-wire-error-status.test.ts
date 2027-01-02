import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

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

async function run(before: Doc, after: Doc, exitCode: number, options: { openapi?: string; wire?: boolean } = {}) {
  const { openapi = '3.1.0', wire = true } = options;
  const dir = mkdtempSync(join(tmpdir(), 'oagen-968-'));
  function write(name: string, content: Doc) {
    const file = join(dir, name + '.json');
    writeFileSync(file, JSON.stringify({ openapi, info: { title: 'Pets', version: '1.0.0' }, ...content }));
    return file;
  }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  log.mockClear();
  try {
    await expect(diffCommand({ old: write('old', before), new: write('new', after), wire })).rejects.toMatchObject({
      exitCode,
    });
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

  // The listed x00 response of the class does not cover the new status.
  it('reports a 503 beside a listed 500 as additive, whatever its body', async () => {
    const bare = { description: 'Response' };
    for (const [listed, next] of [
      [problem, problem],
      [problem, other],
      [problem, bare],
      [bare, problem],
    ]) {
      const before = pets({ ...base, 500: listed });
      const after = pets({ ...base, 500: listed, 503: next });
      const forward = await run(before, after, 1, { openapi });
      expect(forward.changes).toEqual([added('503', 'additive')]);
      expect(forward.summary).toMatchObject({ breaking: 0, additive: 1, unapprovedBreaking: 0 });
      const reverse = await run(after, before, 1, { openapi });
      expect(reverse.changes).toEqual([removed('503', 'additive')]);
    }
  });

  it('reports a 404 without a header of the listed 400 as additive', async () => {
    const limit = { 'X-Rate-Limit': { required: true, schema: { type: 'integer' } } };
    const listed = { 200: base[200], 400: response(message('string'), limit) };
    const before = pets(listed);
    for (const headers of [undefined, limit, { 'X-Request-Id': { schema: text } }]) {
      const after = pets({ ...listed, 404: response(message('string'), headers) });
      expect((await run(before, after, 1, { openapi })).changes).toEqual([added('404', 'additive')]);
    }
  });

  it('locates a referenced new response', async () => {
    const ref = { $ref: '#/components/responses/Problem' };
    const components = (extra?: Doc) => ({ responses: { Problem: problem, ...extra } });
    const before = pets({ ...base, 500: ref }, components());
    const same = await run(before, pets({ ...base, 500: ref, 503: ref }, components()), 1, { openapi });
    expect(same.changes).toEqual([{ ...added('503', 'additive'), newPointer: '/components/responses/Problem' }]);
    const moved = { $ref: '#/components/responses/Other' };
    const report = await run(before, pets({ ...base, 500: ref, 503: moved }, components({ Other: other })), 1, {
      openapi,
    });
    expect(report.changes).toEqual([{ ...added('503', 'additive'), newPointer: '/components/responses/Other' }]);
  });

  it('compares a new 503 with a range or a default of the old document', async () => {
    for (const fallback of ['5XX', 'default']) {
      const before = pets({ ...base, 500: other, [fallback]: problem });
      await run(before, pets({ ...base, 500: other, [fallback]: problem, 503: problem }), 0, { openapi });
      const report = await run(before, pets({ ...base, 500: other, [fallback]: problem, 503: other }), 2, { openapi });
      expect(report.changes).toMatchObject([
        { kind: 'response-body-changed', status: '503', classification: 'breaking', keyword: 'type' },
      ]);
    }
  });

  it('keeps a new success or redirect status, and a retyped field of a listed error, breaking', async () => {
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

  // A listed error status has the rules of each other listed status.
  it('reports a new header on a listed 503 as additive and its removal as breaking', async () => {
    const listed = { ...base, 503: problem };
    const pointer = at + '503/headers/Retry-After';
    const header = (classification: string, pointers: Doc) => ({
      kind: 'response-header-changed',
      operation,
      status: '503',
      header: 'retry-after',
      classification,
      keyword: 'headers',
      ...pointers,
      approval: null,
    });
    for (const required of [false, true]) {
      const retry = { 'Retry-After': { required, schema: { type: 'integer' } } };
      const before = pets(listed);
      const after = pets({ ...listed, 503: response(message('string'), retry) });
      const forward = await run(before, after, 1, { openapi });
      expect(forward.changes).toEqual([header('additive', { newPointer: pointer })]);
      expect(forward.summary).toMatchObject({ breaking: 0, additive: 1 });
      const reverse = await run(after, before, 2, { openapi });
      expect(reverse.changes).toEqual([header('breaking', { oldPointer: pointer })]);
    }
  });

  it('reports a tighter body of a listed 400 as additive and a looser body as breaking', async () => {
    const limited = (maxLength?: number) =>
      response({
        type: 'object',
        required: ['message'],
        properties: { message: { ...text, ...(maxLength !== undefined && { maxLength }) } },
      });
    const pointer = at + '400/content/application~1json/schema/properties/message/maxLength';
    const body = (classification: string, pointers: Doc) => ({
      kind: 'response-body-changed',
      operation,
      status: '400',
      classification,
      keyword: 'maxLength',
      ...pointers,
      approval: null,
    });
    const both = { oldPointer: pointer, newPointer: pointer };
    const doc = (maxLength?: number) => pets({ ...base, 400: limited(maxLength) });

    const bounded = await run(doc(), doc(9), 1, { openapi });
    expect(bounded.changes).toEqual([body('additive', { newPointer: pointer })]);
    const lowered = await run(doc(20), doc(9), 1, { openapi });
    expect(lowered.changes).toEqual([body('additive', both)]);

    const unbounded = await run(doc(9), doc(), 2, { openapi });
    expect(unbounded.changes).toEqual([body('breaking', { oldPointer: pointer })]);
    const raised = await run(doc(9), doc(20), 2, { openapi });
    expect(raised.changes).toEqual([body('breaking', both)]);
    expect(raised.summary).toMatchObject({ breaking: 1, additive: 0, unapprovedBreaking: 1 });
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
