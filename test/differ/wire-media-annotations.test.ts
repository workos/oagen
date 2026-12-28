import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

function media(field: object) {
  const properties = { status: { type: 'string', ...field } };
  return { schema: { type: 'object', properties } };
}

async function pets(content: object) {
  const get = { operationId: 'listPets', responses: { 200: { description: 'OK', content } } };
  const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { get } } };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

const json = 'application/json';
const charset = 'application/json; charset=utf-8';
const pointer = (key: string, keyword: string) =>
  '/paths/~1pets/get/responses/200/content/' + key.replace('/', '~1') + '/schema/properties/status/' + keyword;

it.each([charset, 'Application/JSON'])('pairs response annotations across %s (#1028)', async (key) => {
  for (const keyword of ['default', 'description']) {
    const before = await pets({ [json]: media({ [keyword]: 'available' }) });
    const after = await pets({ [key]: media({ [keyword]: 'sold' }) });
    const report = diffWire(before, after, true);
    expect(report.summary).toEqual({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      { keyword, oldPointer: pointer(json, keyword), newPointer: pointer(key, keyword) },
    ]);
    expect(diffWire(after, before, true).changes).toMatchObject([
      { keyword, oldPointer: pointer(key, keyword), newPointer: pointer(json, keyword) },
    ]);
    expect(diffWire(before, await pets({ [key]: media({ [keyword]: 'available' }) }), true).changes).toEqual([]);
  }
});

it('keeps exact matches ahead of charset fallbacks and ignores unrelated media types', async () => {
  const first = media({ default: 'available' });
  const second = media({ default: 'sold' });
  const before = await pets({ [json]: first, [charset]: second });
  const reordered = await pets({ [charset]: second, [json]: first });
  expect(diffWire(before, reordered, true).changes).toEqual([]);
  const other = await pets({ 'text/plain': media({ default: 'unrelated' }) });
  expect(diffWire(before, other, true).summary.documentation).toBe(0);
});

it('follows the effective wildcard representation for an inherited default', async () => {
  const before = await pets({ 'application/*': media({ default: 'available' }) });
  const after = await pets({ [json]: media({ default: 'sold' }) });
  expect(diffWire(before, after, true).changes).toContainEqual(
    expect.objectContaining({
      keyword: 'default',
      oldPointer: pointer('application/*', 'default'),
      newPointer: pointer(json, 'default'),
    }),
  );
});

const limits = (age: number, size = 5) => ({
  schema: {
    type: 'object',
    properties: { age: { type: 'integer', maximum: age }, size: { type: 'integer', maximum: size } },
  },
});
const escaped = (key: string) => key.replace('/', '~1');
const located = (changes: ReturnType<typeof diffWire>['changes']) =>
  changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);

type Site = 'request' | 'webhook' | 'callback' | 'parameter' | 'header';
const roots: Record<Site, string> = {
  request: '/paths/~1pets/post/requestBody/content/',
  webhook: '/webhooks/petEvent/post/responses/200/content/',
  callback: '/paths/~1pets/post/callbacks/onEvent/{$request.query.url}/post/responses/200/content/',
  parameter: '/paths/~1pets/post/parameters/0/content/',
  header: '/paths/~1pets/post/responses/200/headers/X-Pets/content/',
};

/** Declare one `content` map at a site that the client writes, or at a header. */
async function site(kind: Site, content: object) {
  const ok = { description: 'OK' };
  const reply = { post: { responses: { 200: { ...ok, content } } } };
  const url = { name: 'url', in: 'query', ...(kind === 'parameter' ? { content } : { schema: { type: 'string' } }) };
  const post = {
    operationId: 'createPet',
    parameters: [url],
    ...(kind === 'request' && { requestBody: { content } }),
    responses: { 200: { ...ok, ...(kind === 'header' && { headers: { 'X-Pets': { content } } }) } },
    ...(kind === 'callback' && { callbacks: { onEvent: { '{$request.query.url}': reply } } }),
  };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    ...(kind === 'webhook' && { webhooks: { petEvent: reply } }),
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it.each([
  ['webhook', 'additive'],
  ['callback', 'additive'],
  ['request', 'breaking'],
] as const)('locates a default that the client writes under a respelled key (%s)', async (kind, classification) => {
  const before = await site(kind, { [json]: media({ default: 'available' }) });
  const tail = '/schema/properties/status/default';
  for (const key of [charset, 'Application/JSON']) {
    const after = await site(kind, { [key]: media({ default: 'pending' }) });
    expect(located(diffWire(before, after, true).changes)).toEqual([
      [classification, 'default', roots[kind] + escaped(json) + tail, roots[kind] + escaped(key) + tail],
    ]);
    expect(located(diffWire(after, before, true).changes)).toEqual([
      [classification, 'default', roots[kind] + escaped(key) + tail, roots[kind] + escaped(json) + tail],
    ]);
    // The same key gives the same entry, with the same pointer on each side.
    const same = await site(kind, { [json]: media({ default: 'pending' }) });
    expect(located(diffWire(before, same, true).changes)).toEqual([
      [classification, 'default', roots[kind] + escaped(json) + tail, roots[kind] + escaped(json) + tail],
    ]);
  }
});

it.each([charset, 'Application/JSON', 'application/json; charset=UTF-8'])(
  'approves one limit under the respelled key %s',
  async (key) => {
    const body = '/paths/~1pets/get/responses/200/content/';
    const maximum = (media: string, field: string) =>
      body + escaped(media) + '/schema/properties/' + field + '/maximum';
    const rule = {
      operation: 'GET /pets',
      kind: 'response-body-changed',
      pointer: maximum(key, 'age'),
      reason: 'Readers accept older pets.',
    };
    const before = await pets({ [json]: limits(5) });
    const one = diffWire(before, await pets({ [key]: limits(9) }), true).changes;
    expect(located(one)).toEqual([['breaking', 'maximum', maximum(json, 'age'), maximum(key, 'age')]]);
    expect(reviewWireChanges(one, [rule])).toMatchObject({ failed: false, approvedBreaking: 1 });
    const two = diffWire(before, await pets({ [key]: limits(9, 9) }), true).changes;
    expect(located(two)).toEqual([
      ['breaking', 'maximum', maximum(json, 'age'), maximum(key, 'age')],
      ['breaking', 'maximum', maximum(json, 'size'), maximum(key, 'size')],
    ]);
    expect(reviewWireChanges(two, [rule])).toMatchObject({ failed: true, approvedBreaking: 1, unapprovedBreaking: 1 });
    expect(located(diffWire(await pets({ [key]: limits(9) }), before, true).changes)).toEqual([
      ['additive', 'maximum', maximum(key, 'age'), maximum(json, 'age')],
    ]);
  },
);

it.each(['parameter', 'header'] as const)('locates a limit of a %s that declares content', async (kind) => {
  const before = await site(kind, { [json]: limits(5) });
  const after = await site(kind, { [charset]: limits(3) });
  const tail = '/schema/properties/age/maximum';
  expect(located(diffWire(before, after, true).changes)).toEqual([
    [
      kind === 'parameter' ? 'breaking' : 'additive',
      'maximum',
      roots[kind] + escaped(json) + tail,
      roots[kind] + escaped(charset) + tail,
    ],
  ]);
});

it('keeps the entries of a key that has no counterpart of the same media range', async () => {
  const content = '/paths/~1pets/get/responses/200/content/';
  const before = await pets({ [json]: limits(5) });
  expect(diffWire(before, await pets({ [charset]: limits(5) }), true).changes).toEqual([]);
  for (const [from, to] of [
    [json, 'text/plain'],
    ['*/*', json],
    ['application/*', json],
    ['application/json; version=1', 'application/json; version=2'],
  ]) {
    const changes = diffWire(await pets({ [from]: limits(5) }), await pets({ [to]: limits(9) }), true).changes;
    expect(changes.map((change) => [change.keyword, change.oldPointer, change.newPointer])).toEqual([
      ['content', content + escaped(from), undefined],
      ['content', undefined, content + escaped(to)],
    ]);
  }
  // A respelled key keeps its edit beside a key that is new.
  const added = await pets({ [charset]: limits(9), 'text/plain': { schema: { type: 'string' } } });
  expect(diffWire(before, added, true).changes.map((change) => [change.keyword, change.newPointer])).toEqual([
    ['maximum', content + escaped(charset) + '/schema/properties/age/maximum'],
    ['content', content + 'text~1plain'],
  ]);
});

const upper = 'Application/JSON';
const response = '/paths/~1pets/get/responses/200/content/';

it.each([charset, upper])('lists the key %s beside the key that stays as an addition', async (twin) => {
  // The compatibility check reads the new key against `application/json`,
  // but that declaration did not change. Thus no edit can point at it.
  const before = await pets({ [json]: limits(5) });
  const after = await pets({ [json]: limits(5), [twin]: limits(9) });
  expect(located(diffWire(before, after, true).changes)).toEqual([
    ['breaking', 'content', undefined, response + escaped(twin)],
  ]);
  expect(located(diffWire(after, before, true).changes)).toEqual([
    ['additive', 'content', response + escaped(twin), undefined],
  ]);
  for (const kind of ['request', 'parameter'] as const) {
    const old = await site(kind, { [json]: limits(5) });
    const next = await site(kind, { [json]: limits(5), [twin]: limits(9) });
    expect(located(diffWire(old, next, true).changes)).toEqual([
      ['additive', 'content', undefined, roots[kind] + escaped(twin)],
    ]);
    expect(located(diffWire(next, old, true).changes)).toEqual([
      ['breaking', 'content', roots[kind] + escaped(twin), undefined],
    ]);
  }
});

it('pairs a new spelling only with one key', async () => {
  const before = await pets({ [json]: limits(5) });
  // Two keys beside the key that stays are two additions.
  const beside = await pets({ [json]: limits(5), [upper]: limits(9), [charset]: limits(7) });
  expect(located(diffWire(before, beside, true).changes)).toEqual([
    ['breaking', 'content', undefined, response + escaped(upper)],
    ['breaking', 'content', undefined, response + escaped(charset)],
  ]);
  // Two spellings for one key: no key is the new spelling of the old key.
  const split = await pets({ [upper]: limits(9), [charset]: limits(7) });
  expect(located(diffWire(before, split, true).changes)).toEqual([
    ['breaking', 'content', response + escaped(json), undefined],
    ['breaking', 'content', undefined, response + escaped(upper)],
    ['breaking', 'content', undefined, response + escaped(charset)],
  ]);
  // The key that stays keeps its own edit beside the addition.
  const edited = await pets({ [json]: limits(7), [charset]: limits(9) });
  const maximum = response + escaped(json) + '/schema/properties/age/maximum';
  expect(located(diffWire(before, edited, true).changes)).toEqual([
    ['breaking', 'maximum', maximum, maximum],
    ['breaking', 'content', undefined, response + escaped(charset)],
  ]);
});

it.each(['default', 'description'])('reports no %s edit for a key beside the key that stays', async (keyword) => {
  const before = await pets({ [json]: media({ [keyword]: 'available' }) });
  const after = await pets({ [json]: media({ [keyword]: 'available' }), [charset]: media({ [keyword]: 'sold' }) });
  for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
    expect(report.changes).toEqual([]);
    expect(report.summary).toEqual({ breaking: 0, additive: 0, documentation: 0 });
  }
  // The key that stays still reports its own annotation.
  const edited = await pets({ [json]: media({ [keyword]: 'pending' }), [charset]: media({ [keyword]: 'sold' }) });
  expect(diffWire(before, edited, true).changes).toMatchObject([
    { keyword, oldPointer: pointer(json, keyword), newPointer: pointer(json, keyword) },
  ]);
});
