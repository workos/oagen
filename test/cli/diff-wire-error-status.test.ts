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
const callbackSite = 'POST /pets callback adopted POST {$request.query.url}';
const hook = (responses: Doc) => ({ paths: {}, webhooks: { adopted: { post: { responses } } } });
const hookSite = 'webhook adopted POST';
const hookAt = '/webhooks/adopted/post/responses/';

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

  it('reports a new 201 with the body of the listed 200 as additive', async () => {
    const before = pets(base);
    const after = pets({ ...base, 201: base[200] });
    const forward = await run(before, after, 1, { openapi });
    expect(forward.changes).toEqual([added('201', 'additive')]);
    expect(forward.summary).toMatchObject({ breaking: 0, additive: 1, unapprovedBreaking: 0 });
    // A client can have a branch for the status, so its removal stays breaking.
    const reverse = await run(after, before, 2, { openapi });
    expect(reverse.changes).toEqual([removed('201', 'breaking')]);
  });

  it('keeps a new success or redirect status, and a changed listed error, breaking', async () => {
    const before = pets(base);
    for (const status of ['302', '2XX', '3XX']) {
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

  it('reports a new default beside the listed 200 as additive, as its removal is', async () => {
    const before = pets(base);
    for (const fallback of [problem, other, base[200], { description: 'Response' }]) {
      const after = pets({ ...base, default: fallback });
      const forward = await run(before, after, 1, { openapi });
      expect(forward.changes).toEqual([added('default', 'additive')]);
      expect(forward.summary).toMatchObject({ breaking: 0, additive: 1, unapprovedBreaking: 0 });
      const reverse = await run(after, before, 1, { openapi });
      expect(reverse.changes).toEqual([removed('default', 'additive')]);
    }
  });

  it('reports a removed 503 acknowledgement of a callback as additive beside the listed 500', async () => {
    const before = callback({ 200: problem, 500: problem });
    for (const reply of [problem, other]) {
      const after = callback({ 200: problem, 500: problem, 503: reply });
      const forward = await run(before, after, 1, { openapi });
      expect(forward.changes).toMatchObject([
        { ...added('503', 'additive'), operation: callbackSite, newPointer: expect.any(String) },
      ]);
      const reverse = await run(after, before, 1, { openapi });
      expect(reverse.changes).toMatchObject([
        { ...removed('503', 'additive'), operation: callbackSite, oldPointer: expect.any(String) },
      ]);
    }
  });

  it('keeps a removed 503 acknowledgement of a callback breaking without a listed 500', async () => {
    for (const listed of [{ 200: problem }, { 200: problem, 502: problem }, { 200: problem, 400: problem }]) {
      const before = callback(listed);
      const after = callback({ ...listed, 503: problem });
      const forward = await run(before, after, 1, { openapi });
      expect(forward.changes).toMatchObject([
        { ...added('503', 'additive'), operation: callbackSite, newPointer: expect.any(String) },
      ]);
      const reverse = await run(after, before, 2, { openapi });
      expect(reverse.changes).toMatchObject([
        { ...removed('503', 'breaking'), operation: callbackSite, oldPointer: expect.any(String) },
      ]);
    }
  });
});

describe('a new error status outside an HTTP operation response (#968)', () => {
  it('reports a removed 503 acknowledgement of a webhook as additive beside the listed 500', async () => {
    const pointer = hookAt + '503';
    const before = hook({ 200: problem, 500: problem });
    for (const reply of [problem, other]) {
      const after = hook({ 200: problem, 500: problem, 503: reply });
      const forward = await run(before, after, 1);
      expect(forward.changes).toEqual([{ ...added('503', 'additive'), operation: hookSite, newPointer: pointer }]);
      const reverse = await run(after, before, 1);
      expect(reverse.changes).toEqual([{ ...removed('503', 'additive'), operation: hookSite, oldPointer: pointer }]);
      expect(reverse.summary).toMatchObject({ breaking: 0, additive: 1, unapprovedBreaking: 0 });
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

describe('a default response beside a listed 2xx with --wire (follow-up of #968)', () => {
  const ok = base[200];
  const errors = { 400: problem };

  it.each(['201', '2XX'])('reports a new default beside a listed %s as additive', async (status) => {
    const listed = { [status]: ok };
    const forward = await run(pets(listed), pets({ ...listed, default: problem }), 1);
    expect(forward.changes).toEqual([added('default', 'additive')]);
    const reverse = await run(pets({ ...listed, default: problem }), pets(listed), 1);
    expect(reverse.changes).toEqual([removed('default', 'additive')]);
  });

  it('gives a default the verdict of the 4XX and 5XX ranges beside 1XX, 2XX and 3XX', async () => {
    const empty = { description: 'Response' };
    const listed = { '1XX': empty, '2XX': ok, '3XX': empty };
    const ranges = await run(pets(listed), pets({ ...listed, '4XX': problem, '5XX': problem }), 1);
    expect(ranges.changes).toEqual([added('4XX', 'additive'), added('5XX', 'additive')]);
    const fallback = await run(pets(listed), pets({ ...listed, default: problem }), 1);
    expect(fallback.changes).toEqual([added('default', 'additive')]);
    const reverse = await run(pets({ ...listed, default: problem }), pets(listed), 1);
    expect(reverse.changes).toEqual([removed('default', 'additive')]);
  });

  it('locates a referenced default response', async () => {
    const ref = { $ref: '#/components/responses/Problem' };
    const components = { responses: { Problem: problem } };
    const report = await run(pets(base, components), pets({ ...base, default: ref }, components), 1);
    expect(report.changes).toEqual([{ ...added('default', 'additive'), newPointer: '/components/responses/Problem' }]);
  });

  it('keeps a default breaking when no document lists a 2xx', async () => {
    for (const listed of [errors, { 302: { description: 'Response' } }]) {
      const forward = await run(pets(listed), pets({ ...listed, default: ok }), 2);
      expect(forward.changes).toEqual([added('default', 'breaking')]);
      const reverse = await run(pets({ ...listed, default: ok }), pets(listed), 2);
      expect(reverse.changes).toEqual([removed('default', 'breaking')]);
    }
  });

  it('keeps a default breaking when only one document lists a 2xx', async () => {
    const onlyNew = await run(pets(errors), pets({ ...base, default: problem }), 2);
    expect(onlyNew.changes).toEqual([added('200', 'breaking'), added('default', 'breaking')]);
    // The new default covers the 200 of the old document, with the same body.
    const onlyOld = await run(pets(base), pets({ ...errors, default: ok }), 2);
    expect(onlyOld.changes).toEqual([added('default', 'breaking')]);
    const replaced = await run(pets({ 200: ok }), pets({ default: problem }), 2);
    expect(replaced.changes).toContainEqual(added('default', 'breaking'));
    expect(replaced.changes).toContainEqual(
      expect.objectContaining({ kind: 'response-body-changed', status: '200', classification: 'breaking' }),
    );
  });

  it('keeps the comparison of a listed error that the new default covers', async () => {
    const same = await run(pets(base), pets({ 200: ok, default: problem }), 1);
    expect(same.changes).toEqual([added('default', 'additive')]);
    const report = await run(pets(base), pets({ 200: ok, default: other }), 2);
    expect(report.changes).toMatchObject([
      { kind: 'response-body-changed', status: '400', classification: 'breaking', keyword: 'type' },
      added('default', 'additive'),
    ]);
    expect(report.summary).toMatchObject({ breaking: 1, additive: 1, unapprovedBreaking: 1 });
  });

  it('keeps a new redirect breaking beside a new default', async () => {
    const report = await run(pets(base), pets({ ...base, 302: { description: 'Response' }, default: problem }), 2);
    expect(report.changes).toEqual([added('302', 'breaking'), added('default', 'additive')]);
  });

  it('keeps the rule of the SDK comparison', async () => {
    const before = pets(base);
    const after = pets({ ...base, default: other });
    const forward = await run(before, after, 1, { wire: false });
    expect(forward.changes).toContainEqual(
      expect.objectContaining({ kind: 'operation-modified', classification: 'additive' }),
    );
    const reverse = await run(after, before, 2, { wire: false });
    expect(reverse.changes).toContainEqual(
      expect.objectContaining({ kind: 'operation-modified', classification: 'breaking' }),
    );
  });
});

describe('a removed error acknowledgement with --wire (follow-up of #968)', () => {
  const empty = { description: 'Response' };
  const ok = { 200: empty };

  it.each([
    ['404', '400'],
    ['5XX', '500'],
  ])('reports a removed %s acknowledgement as additive beside the listed %s', async (status, x00) => {
    const listed = { ...ok, [x00]: empty };
    const reverse = await run(hook({ ...listed, [status]: problem }), hook(listed), 1);
    expect(reverse.changes).toEqual([
      { ...removed(status, 'additive'), operation: hookSite, oldPointer: hookAt + status },
    ]);
  });

  it.each([
    ['503', 'no 5xx', ok],
    ['503', 'a 502', { ...ok, 502: empty }],
    ['404', 'a 500', { ...ok, 500: empty }],
    ['5XX', 'no 500', ok],
  ])('keeps a removed %s acknowledgement breaking beside %s', async (status, _, listed) => {
    const forward = await run(hook(listed), hook({ ...listed, [status]: empty }), 1);
    expect(forward.changes).toEqual([
      { ...added(status, 'additive'), operation: hookSite, newPointer: hookAt + status },
    ]);
    const reverse = await run(hook({ ...listed, [status]: empty }), hook(listed), 2);
    expect(reverse.changes).toEqual([
      { ...removed(status, 'breaking'), operation: hookSite, oldPointer: hookAt + status },
    ]);
  });

  it('keeps a removed 500 acknowledgement breaking', async () => {
    for (const listed of [ok, { ...ok, 503: empty }]) {
      const reverse = await run(hook({ ...listed, 500: empty }), hook(listed), 2);
      expect(reverse.changes).toEqual([
        { ...removed('500', 'breaking'), operation: hookSite, oldPointer: hookAt + '500' },
      ]);
    }
  });

  it('reports an acknowledgement that moves to the 500 as additive', async () => {
    const forward = await run(hook({ ...ok, 503: empty }), hook({ ...ok, 500: empty }), 1);
    expect(forward.changes).toEqual([
      { ...removed('503', 'additive'), operation: hookSite, oldPointer: hookAt + '503' },
      { ...added('500', 'additive'), operation: hookSite, newPointer: hookAt + '500' },
    ]);
    const reverse = await run(hook({ ...ok, 500: empty }), hook({ ...ok, 503: empty }), 2);
    expect(reverse.changes).toEqual([
      { ...removed('500', 'breaking'), operation: hookSite, oldPointer: hookAt + '500' },
      { ...added('503', 'additive'), operation: hookSite, newPointer: hookAt + '503' },
    ]);
  });

  it('keeps the rule of a default, a 201 and a 301 acknowledgement', async () => {
    for (const [status, listed] of [
      ['default', { ...ok, 400: empty, 500: empty }],
      ['201', ok],
      ['301', { ...ok, 300: empty }],
    ] as const) {
      const forward = await run(hook(listed), hook({ ...listed, [status]: empty }), 1);
      expect(forward.changes).toEqual([
        { ...added(status, 'additive'), operation: hookSite, newPointer: hookAt + status },
      ]);
      const reverse = await run(hook({ ...listed, [status]: empty }), hook(listed), 2);
      expect(reverse.changes).toEqual([
        { ...removed(status, 'breaking'), operation: hookSite, oldPointer: hookAt + status },
      ]);
    }
  });

  it('applies the rule to a callback of a callback and to a callback of a webhook', async () => {
    const inner = (responses: Doc) => ({ done: { '{$request.body#/url}': { post: { responses } } } });
    const nested = (responses: Doc) => {
      const doc = callback(ok);
      Object.assign(doc.paths['/pets'].post.callbacks.adopted['{$request.query.url}'].post, {
        callbacks: inner(responses),
      });
      return doc;
    };
    const hooked = (responses: Doc) => {
      const doc = hook(ok);
      Object.assign(doc.webhooks.adopted.post, { callbacks: inner(responses) });
      return doc;
    };
    const done = ' callback done POST {$request.body#/url}';
    for (const [document, operation] of [
      [nested, callbackSite + done],
      [hooked, hookSite + done],
    ] as const) {
      const entry = (classification: string) => ({
        ...removed('503', classification),
        operation,
        oldPointer: expect.stringMatching(/\/callbacks\/done\/.*\/post\/responses\/503$/),
      });
      const listed = { ...ok, 500: empty };
      const reverse = await run(document({ ...listed, 503: empty }), document(listed), 1);
      expect(reverse.changes).toEqual([entry('additive')]);
      const kept = await run(document({ ...ok, 503: empty }), document(ok), 2);
      expect(kept.changes).toEqual([entry('breaking')]);
    }
  });
});

describe('a new 201 beside a listed 200 with --wire (follow-up of #968)', () => {
  const ok = base[200];
  const empty = { description: 'Response' };
  const pet = { type: 'object', properties: { id: text, name: text } };
  const rate = { 'X-Rate-Limit': { required: true, schema: { type: 'integer' } } };

  // Each other 2xx code has a meaning that a 200 does not have, and a 2XX
  // range covers those codes.
  it.each(['202', '207', '299', '2xx'])('keeps a new %s with the body of the listed 200 breaking', async (key) => {
    const status = key.toUpperCase();
    const forward = await run(pets(base), pets({ ...base, [key]: ok }), 2);
    expect(forward.changes).toEqual([{ ...added(status, 'breaking'), newPointer: at + key }]);
    const reverse = await run(pets({ ...base, [key]: ok }), pets(base), 2);
    expect(reverse.changes).toEqual([{ ...removed(status, 'breaking'), oldPointer: at + key }]);
  });

  it('keeps a new 206 with a Content-Range header breaking beside a 200 with the same body', async () => {
    const file = {
      description: 'File',
      content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
    };
    const part = { ...file, headers: { 'Content-Range': { required: true, schema: text } } };
    const partial = await run(pets({ 200: file }), pets({ 200: file, 206: part }), 2);
    expect(partial.changes).toEqual([added('206', 'breaking')]);
    expect(partial.summary).toMatchObject({ breaking: 1, additive: 0, unapprovedBreaking: 1 });
    // A 201 with the same entry is a complete response for the client.
    const created = await run(pets({ 200: file }), pets({ 200: file, 201: part }), 1);
    expect(created.changes).toEqual([added('201', 'additive')]);
  });

  it('locates a referenced new response', async () => {
    const ref = { $ref: '#/components/responses/Pets' };
    const components = { responses: { Pets: ok } };
    const before = pets({ 200: ref }, components);
    const after = pets({ 200: ref, 201: ref }, components);
    const forward = await run(before, after, 1);
    expect(forward.changes).toEqual([{ ...added('201', 'additive'), newPointer: '/components/responses/Pets' }]);
    const reverse = await run(after, before, 2);
    expect(reverse.changes).toEqual([{ ...removed('201', 'breaking'), oldPointer: '/components/responses/Pets' }]);
  });

  it('reports a new 201 with an additive difference from the 200 as additive', async () => {
    const trace = { 'X-Trace': { schema: text } };
    const loose = { 200: response(pet) };
    for (const [listed, next] of [
      [{ 200: ok }, response({ type: 'array', items: text }, trace)],
      [loose, response({ ...pet, required: ['id'] })],
    ] as const) {
      const report = await run(pets(listed), pets({ ...listed, 201: next }), 1);
      expect(report.changes).toEqual([added('201', 'additive')]);
    }
  });

  it.each([
    ['another body', { 200: ok }, response(pet)],
    ['a wider body', { 200: response({ ...pet, required: ['id'] }) }, response(pet)],
    ['no body', { 200: ok }, empty],
    ['a body that the 200 does not have', { 200: empty }, ok],
    ['no required header of the 200', { 200: response({ type: 'array', items: text }, rate) }, ok],
  ])('keeps a new 201 breaking when it has %s', async (_, listed, next) => {
    const forward = await run(pets(listed), pets({ ...listed, 201: next }), 2);
    expect(forward.changes).toEqual([added('201', 'breaking')]);
    expect(forward.summary).toMatchObject({ breaking: 1, additive: 0, unapprovedBreaking: 1 });
    const reverse = await run(pets({ ...listed, 201: next }), pets(listed), 2);
    expect(reverse.changes).toEqual([removed('201', 'breaking')]);
  });

  it('keeps a new 204 breaking beside a 200 with a body and beside a 200 without one', async () => {
    const bodiless = await run(pets({ 200: empty }), pets({ 200: empty, 204: empty }), 2);
    expect(bodiless.changes).toEqual([added('204', 'breaking')]);
    const lost = await run(pets({ 200: ok }), pets({ 200: ok, 204: empty }), 2);
    expect(lost.changes).toEqual([added('204', 'breaking')]);
    // A 201 without a body is the entry of the 200 without a body.
    const created = await run(pets({ 200: empty }), pets({ 200: empty, 201: empty }), 1);
    expect(created.changes).toEqual([added('201', 'additive')]);
  });

  it('keeps a new 201 or 200 breaking when the old document lists no 200', async () => {
    const accepted = { 202: ok };
    const second = await run(pets(accepted), pets({ ...accepted, 201: ok }), 2);
    expect(second.changes).toEqual([added('201', 'breaking')]);
    const created = { 201: ok };
    const success = await run(pets(created), pets({ ...created, 200: ok }), 2);
    expect(success.changes).toEqual([added('200', 'breaking')]);
    const onlyNew = await run(pets({ 400: problem }), pets({ ...base, 201: ok }), 2);
    expect(onlyNew.changes).toEqual([added('200', 'breaking'), added('201', 'breaking')]);
  });

  it('reports a status that moves from 200 to 201 as a breaking removal and an additive addition', async () => {
    const forward = await run(pets({ 200: ok }), pets({ 201: ok }), 2);
    expect(forward.changes).toEqual([removed('200', 'breaking'), added('201', 'additive')]);
    expect(forward.summary).toMatchObject({ breaking: 1, additive: 1, unapprovedBreaking: 1 });
    const reverse = await run(pets({ 201: ok }), pets({ 200: ok }), 2);
    expect(reverse.changes).toEqual([removed('201', 'breaking'), added('200', 'breaking')]);
  });

  it('keeps a new 301 breaking beside a listed 300, and a new 101 beside a listed 100', async () => {
    for (const [status, x00] of [
      ['301', '300'],
      ['101', '100'],
    ]) {
      const listed = { ...base, [x00]: empty };
      const report = await run(pets(listed), pets({ ...listed, [status]: empty }), 2);
      expect(report.changes).toEqual([added(status, 'breaking')]);
    }
  });

  it('keeps the rule of a 2xx acknowledgement of a webhook and of a callback', async () => {
    for (const [document, operation] of [
      [hook, hookSite],
      [callback, callbackSite],
    ] as const) {
      const entry = (change: object, pointer: string) => ({ ...change, operation, [pointer]: expect.any(String) });
      const forward = await run(document({ 200: ok }), document({ 200: ok, 201: ok }), 1);
      expect(forward.changes).toEqual([entry(added('201', 'additive'), 'newPointer')]);
      const reverse = await run(document({ 200: ok, 201: ok }), document({ 200: ok }), 2);
      expect(reverse.changes).toEqual([entry(removed('201', 'breaking'), 'oldPointer')]);
    }
  });

  it('keeps the result of the SDK comparison', async () => {
    const before = pets(base);
    const after = pets({ ...base, 201: ok });
    const forward = await run(before, after, 0, { wire: false });
    expect(forward.changes).toEqual([]);
    const reverse = await run(after, before, 2, { wire: false });
    expect(reverse.changes).toContainEqual(
      expect.objectContaining({ kind: 'operation-modified', classification: 'breaking' }),
    );
  });
});
