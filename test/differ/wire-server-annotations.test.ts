import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pairedServers } from '../../src/differ/servers.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Doc = Record<string, unknown>;
type Site = 'document' | 'operation' | 'webhook' | 'callback';
type Wire = Awaited<ReturnType<typeof api>>;
type Entry = [string | undefined, string | undefined, string | undefined, string | undefined];

const ok = { description: 'OK' };
const text = { type: 'string' };
const roots: Record<Site, string> = {
  document: '/servers',
  operation: '/paths/~1pets/get/servers',
  webhook: '/webhooks/petChanged/post/servers',
  callback: '/paths/~1pets/get/callbacks/onEvent/{$request.query.url}/post/servers',
};
const operations: Record<Site, string | undefined> = {
  document: undefined,
  operation: 'GET /pets',
  webhook: 'webhook petChanged POST',
  callback: 'GET /pets callback onEvent POST {$request.query.url}',
};

// The parser gives a warning for a server that it cannot read.
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Put one `servers` value at a site. `extra` gives more keys to the document. */
async function api(site: Site, servers: unknown, openapi = '3.1.0', extra: Doc = {}, item: Doc = {}) {
  const own = (at: Site) => site === at && servers !== undefined && { servers };
  const requestBody = { content: { 'application/json': { schema: text } } };
  const receiver = { post: { requestBody, responses: { 204: ok }, ...own('webhook'), ...own('callback') } };
  const get = {
    operationId: 'listPets',
    ...own('operation'),
    ...(site === 'callback' && { callbacks: { onEvent: { '{$request.query.url}': receiver } } }),
    responses: { 200: ok },
  };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    ...own('document'),
    paths: site === 'webhook' ? {} : { '/pets': { ...item, get } },
    ...(site === 'webhook' && { webhooks: { petChanged: receiver } }),
    ...extra,
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

/** List the documentation entries of a report. The verdict and the located
 * entries come from two walks. They must name the same operations, and no
 * entry can have the keyword of the site in place of its own keyword. */
function documented(before: Wire, after: Wire): Entry[] {
  const texts = (detailed: boolean) =>
    diffWire(before, after, detailed).changes.filter((change) => change.classification === 'documentation');
  const entries = texts(true);
  expect(new Set(entries.map((entry) => entry.operation))).toEqual(new Set(texts(false).map((c) => c.operation)));
  expect(entries.map((entry) => entry.keyword)).not.toContain('documentation');
  return entries.map((entry) => [entry.operation, entry.keyword, entry.oldPointer, entry.newPointer]);
}
const mirror = (entries: Entry[]) => entries.map(([operation, keyword, a, b]): Entry => [operation, keyword, b, a]);
const others = (before: Wire, after: Wire) =>
  diffWire(before, after, true)
    .changes.filter((change) => change.classification !== 'documentation')
    .map((change) => [change.kind, change.classification, change.keyword, change.oldPointer, change.newPointer]);

/** Compare the two directions with the expected entries of the first. */
async function expectEntries(site: Site, openapi: string, before: unknown, after: unknown, expected: Entry[]) {
  const [a, b] = [await api(site, before, openapi), await api(site, after, openapi)];
  expect(documented(a, b)).toEqual(expected);
  expect(documented(b, a)).toEqual(mirror(expected));
}

const A = 'https://a.example.com';
const B = 'https://b.example.com';
const C = 'https://c.example.com';
const region = 'https://{region}.example.com';
const server = (url: string, description?: string, rest: Doc = {}) => ({
  url,
  ...(description && { description }),
  ...rest,
});
const variable = (rest: Doc, value = 'us') => ({ url: region, variables: { region: { default: value, ...rest } } });

const sites: [Site, string][] = [
  ['document', '3.1.0'],
  ['document', '3.0.3'],
  ['operation', '3.1.0'],
  ['operation', '3.0.3'],
  ['webhook', '3.1.0'],
  ['callback', '3.1.0'],
  ['callback', '3.0.3'],
];

describe.each(sites)('a text of a server of the %s (OpenAPI %s)', (site, openapi) => {
  const operation = operations[site];
  const root = roots[site];

  it('gives one entry with the pointer of a new description', async () => {
    const at = `${root}/0/description`;
    await expectEntries(site, openapi, [server(A, 'a')], [server(A, 'b')], [[operation, 'description', at, at]]);
  });

  it('gives one entry with the pointer of a new extension value', async () => {
    const at = `${root}/1/x-note`;
    const list = (note: string) => [server(A), server(B, 'B', { 'x-note': note })];
    await expectEntries(site, openapi, list('a'), list('b'), [[operation, 'x-note', at, at]]);
  });

  it('gives the pointer of the one document that has the description', async () => {
    const at = `${root}/0/description`;
    await expectEntries(site, openapi, [server(A)], [server(A, 'b')], [[operation, 'description', undefined, at]]);
  });

  it('gives one entry for each text of a variable', async () => {
    const at = `${root}/0/variables/region`;
    await expectEntries(
      site,
      openapi,
      [variable({ description: 'a', 'x-note': 'a' })],
      [variable({ description: 'b', 'x-note': 'b' })],
      [
        [operation, 'description', `${at}/description`, `${at}/description`],
        [operation, 'x-note', `${at}/x-note`, `${at}/x-note`],
      ],
    );
    await expectEntries(
      site,
      openapi,
      [variable({})],
      [variable({ description: 'b' })],
      [[operation, 'description', undefined, `${at}/description`]],
    );
  });

  it('reads the name of a variable as a name', async () => {
    const named = (value: string) => [
      { url: 'https://{description}.example.com', variables: { description: { default: value } } },
    ];
    await expectEntries(site, openapi, named('us'), named('eu'), []);
  });

  it('gives no text entry to a variable that one document has', async () => {
    const url = `${region}/{stage}`;
    const before = [{ url, variables: { region: { default: 'us' } } }];
    const after = [{ url, variables: { region: { default: 'us' }, stage: { default: 'v1', description: 'b' } } }];
    await expectEntries(site, openapi, before, after, []);
  });

  it('gives no entry to a list with a new order', async () => {
    const before = [server(A, 'A'), server(B, 'B'), server(C, 'C')];
    const after = [server(A, 'A'), server(C, 'C'), server(B, 'B')];
    await expectEntries(site, openapi, before, after, []);
  });

  it('gives each pointer the position of the server in its own document', async () => {
    const before = [server(A, 'A'), server(B, 'B'), server(C, 'C')];
    const after = [server(A, 'A'), server(C, 'C'), server(B, 'B2')];
    const expected: Entry[] = [[operation, 'description', `${root}/1/description`, `${root}/2/description`]];
    await expectEntries(site, openapi, before, after, expected);
  });

  it('reads a new spelling of the URL as the same server', async () => {
    const at = `${root}/0/description`;
    const before = [server('HTTPS://API.example.com', 'a')];
    const after = [server('https://api.example.com:443/', 'b')];
    await expectEntries(site, openapi, before, after, [[operation, 'description', at, at]]);
  });

  it('gives no text entry to a server with a new URL', async () => {
    await expectEntries(site, openapi, [server(A, 'a')], [server(B, 'b')], []);
    // The server beside it keeps its pair and its entry.
    const at = `${root}/0/description`;
    const expected: Entry[] = [[operation, 'description', at, at]];
    await expectEntries(site, openapi, [server(A, 'a'), server(B, 'B')], [server(A, 'b'), server(C, 'C')], expected);
  });

  it('gives no text entry to a server that one document has', async () => {
    await expectEntries(site, openapi, [server(A, 'A')], [server(A, 'A'), server(B, 'B')], []);
  });

  // A list that one document has is an addition, as an entry of a map is.
  it('gives no text entry to a list that one document has', async () => {
    await expectEntries(site, openapi, undefined, [server(A, 'a', { 'x-note': 'a' })], []);
    await expectEntries(site, openapi, undefined, [variable({ description: 'a' })], []);
  });

  it('reads an extension with a list value as one annotation', async () => {
    const at = `${root}/0/x-regions`;
    const list = (description: string) => [server(A, 'A', { 'x-regions': [{ name: 'us', description }] })];
    await expectEntries(site, openapi, list('a'), list('b'), [[operation, 'x-regions', at, at]]);
  });
});

describe('the pairs of the servers', () => {
  it('keeps the entries of a real server change, with no text entry (OpenAPI 3.1.0)', async () => {
    const before = await api('document', [server(A, 'a')]);
    const after = await api('document', [server(B, 'b')]);
    expect(documented(before, after)).toEqual([]);
    expect(others(before, after)).toEqual([
      ['base-url-changed', 'breaking', 'servers', '/servers/0', '/servers/0'],
      ['server-added', 'additive', 'servers', undefined, '/servers/0'],
      ['server-removed', 'breaking', 'servers', '/servers/0', undefined],
    ]);
  });

  // The two entries have one template. The compatibility check pairs them
  // by their variables, not by position. The text entry names the same pair.
  it('pairs two servers of one template as the compatibility check does', async () => {
    const entry = (value: string, description: string, values?: string[]) => ({
      ...variable(values ? { enum: values } : {}, value),
      description,
    });
    const before = await api('document', [entry('us', 'US'), entry('eu', 'EU', ['eu'])]);
    const after = await api('document', [entry('eu', 'EU2', ['eu', 'de']), entry('us', 'US')]);
    expect(documented(before, after)).toEqual([
      [undefined, 'description', '/servers/1/description', '/servers/0/description'],
    ]);
    expect(others(before, after)).toEqual([
      ['base-url-changed', 'breaking', 'servers', '/servers/0', '/servers/0'],
      ['server-modified', 'additive', 'enum', undefined, '/servers/0/variables/region/enum/1'],
    ]);
    expect(documented(after, before)).toEqual([
      [undefined, 'description', '/servers/0/description', '/servers/1/description'],
    ]);
  });

  it('pairs two servers of one template by position when their variables are equal', async () => {
    const entry = (description: string) => ({ ...variable({}), description });
    const before = await api('document', [entry('a'), entry('b')]);
    const after = await api('document', [entry('a'), entry('c')]);
    const at = '/servers/1/description';
    expect(documented(before, after)).toEqual([[undefined, 'description', at, at]]);
  });

  it('pairs the entries with no `url` by position', async () => {
    const before = await api('document', [{ description: 'a' }, server(A, 'A')]);
    const after = await api('document', [server(A, 'A'), { description: 'b' }]);
    expect(documented(before, after)).toEqual([
      [undefined, 'description', '/servers/0/description', '/servers/1/description'],
    ]);
    expect(others(before, after)).toEqual([]);
  });

  it('reads the lists of the document and of the operation apart', async () => {
    const both = async (description: string) =>
      api('operation', [server(B, description)], '3.1.0', { servers: [server(A, description)] });
    const operation = '/paths/~1pets/get/servers/0/description';
    expect(documented(await both('a'), await both('b'))).toEqual([
      ['GET /pets', 'description', operation, operation],
      [undefined, 'description', '/servers/0/description', '/servers/0/description'],
    ]);
  });

  it('gives no entry to a list of a path item with a new order', async () => {
    const item = (list: unknown[]) => api('operation', undefined, '3.1.0', {}, { servers: list });
    const before = await item([server(A, 'A'), server(B, 'B'), server(C, 'C')]);
    const after = await item([server(A, 'A'), server(C, 'C'), server(B, 'B')]);
    for (const detailed of [false, true]) {
      expect(diffWire(before, after, detailed).summary).toEqual({ breaking: 0, additive: 0, documentation: 0 });
    }
  });

  it('gives index pairs in the order of the new list', () => {
    const before = [server(A), server(B), server(C)];
    expect(pairedServers(before, [server(C), server(A), server('https://d.example.com'), server(B)])).toEqual([
      [2, 0],
      [0, 1],
      [1, 3],
    ]);
    expect(pairedServers(before, before)).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
  });

  it('gives no pair to a value that is no list', () => {
    for (const value of [undefined, null, true, 3, 'x', {}, { 0: server(A) }]) {
      expect(pairedServers(value, [server(A)])).toEqual([]);
      expect(pairedServers([server(A)], value)).toEqual([]);
    }
  });

  it('pairs the members that are no server with each other only', () => {
    expect(pairedServers([null, server(A), { url: '' }, 'x'], [{ url: 7 }, [], server(A)])).toEqual([
      [0, 0],
      [2, 1],
      [1, 2],
    ]);
  });
});

describe('a name that is also a keyword of the server walk', () => {
  const schema = (description: string) => ({ ...text, description });

  it.each(['servers', 'variables'])('reads a component schema with the name `%s` as a schema', async (name) => {
    const named = (description: string) => ({ components: { schemas: { [name]: schema(description) } } });
    const before = await api('document', [server(A)], '3.1.0', named('a'));
    const after = await api('document', [server(A)], '3.1.0', named('b'));
    const at = `/components/schemas/${name}/description`;
    expect(documented(before, after)).toEqual([[undefined, 'description', at, at]]);
  });

  it.each(['servers', 'variables'])('reads a property with the name `%s` as a schema', async (name) => {
    const named = (description: string) => ({
      components: { schemas: { Pet: { type: 'object', properties: { [name]: schema(description) } } } },
    });
    const before = await api('document', [server(A)], '3.1.0', named('a'));
    const after = await api('document', [server(A)], '3.1.0', named('b'));
    const at = `/components/schemas/Pet/properties/${name}/description`;
    expect(documented(before, after)).toEqual([[undefined, 'description', at, at]]);
  });
});

describe('a `servers` value that is no list of Server Objects', () => {
  const self = { $ref: '#/servers/0' };
  const values: [string, unknown][] = [
    ['true', true],
    ['false', false],
    ['null', null],
    ['a number', 3],
    ['a string', 'x'],
    ['an empty list', []],
    ['an object', { description: 'a' }],
    ['a reference', { $ref: '#/components/schemas/Pet' }],
    ['a reference to itself', self],
  ];

  // Each value goes in five positions: the list, a member, the `url` of a
  // member, the `variables` of a member, and one variable.
  const positions: [string, (value: unknown, description: string) => unknown][] = [
    ['the list', (value) => value],
    ['a member', (value, description) => [value, server(A, description)]],
    ['the `url` of a member', (value, description) => [{ url: value, description }]],
    ['the `variables` of a member', (value, description) => [{ url: region, description, variables: value }]],
    ['a variable', (value, description) => [{ url: region, description, variables: { region: value } }]],
  ];

  it.each(
    positions.flatMap(([position, place]) => values.map(([kind, value]) => [kind, position, place, value] as const)),
  )('gives a report for %s as %s', async (_kind, position, place, value) => {
    for (const site of ['document', 'operation'] as const) {
      const before = await api(site, place(value, 'a'));
      const after = await api(site, place(value, 'b'));
      for (const [a, b] of [
        [before, after],
        [after, before],
        [before, before],
      ]) {
        const entries = documented(a, b);
        // The text of a member is the only edit.
        const edited = a !== b && position !== 'the list';
        expect(entries.map(([, keyword]) => keyword)).toEqual(edited ? ['description'] : []);
      }
    }
  });
});
