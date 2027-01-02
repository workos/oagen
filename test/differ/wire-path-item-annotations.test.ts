import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathItemParameterKeys } from '../../src/differ/endpoint-pointers.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Doc = Record<string, unknown>;
type Kind = 'path' | 'webhook' | 'callback';
type Wire = Awaited<ReturnType<typeof api>>;
type Entry = [string | undefined, string | undefined, string | undefined, string | undefined];
interface Options {
  openapi?: string;
  /** The methods of the path item. */
  methods?: string[];
  /** Keys of each operation of the path item. */
  operation?: Doc;
  /** Keys of the document. */
  root?: Doc;
  /** The key of the path item below `paths`. */
  path?: string;
}

const ok = { description: 'OK' };
const text = { type: 'string' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const expression = '{$request.query.url}';
const roots: Record<Kind, string> = {
  path: '/paths/~1pets',
  webhook: '/webhooks/petChanged',
  callback: `/paths/~1pets/post/callbacks/onEvent/${expression}`,
};
const labels: Record<Kind, (method: string) => string> = {
  path: (method) => `${method.toUpperCase()} /pets`,
  webhook: (method) => `webhook petChanged ${method.toUpperCase()}`,
  callback: (method) => `POST /pets callback onEvent ${method.toUpperCase()} ${expression}`,
};
const first: Record<Kind, string> = { path: 'get', webhook: 'post', callback: 'post' };

// The parser gives a warning for a declaration that it cannot read.
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Declare one path item of a kind. `item` gives the keys of the path item. */
async function api(kind: Kind, item: unknown, options: Options = {}) {
  const { openapi = '3.1.0', methods = [first[kind]], operation = {}, root = {}, path = '/pets' } = options;
  const operations = Object.fromEntries(
    methods.map((method) => [
      method,
      {
        operationId: `${method}Pets`,
        ...(kind !== 'path' && { requestBody: json(text) }),
        responses: { 200: ok },
        ...operation,
      },
    ]),
  );
  const declared = item && typeof item === 'object' && !Array.isArray(item) ? { ...item, ...operations } : item;
  const owner = {
    operationId: 'createPet',
    callbacks: { onEvent: { [expression]: declared } },
    responses: { 201: ok },
  };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: kind === 'path' ? { [path]: declared } : kind === 'callback' ? { '/pets': { post: owner } } : {},
    ...(kind === 'webhook' && { webhooks: { petChanged: declared } }),
    ...root,
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

/** List the documentation entries of a report. The verdict and the located
 * entries come from two walks. They must name the same operations, and no
 * entry can have the keyword of the site in place of its own keyword. */
function documented(before: Wire, after: Wire, fallback = false): Entry[] {
  const texts = (detailed: boolean) =>
    diffWire(before, after, detailed).changes.filter((change) => change.classification === 'documentation');
  const entries = texts(true);
  expect(new Set(entries.map((entry) => entry.operation))).toEqual(new Set(texts(false).map((c) => c.operation)));
  if (!fallback) expect(entries.map((entry) => entry.keyword)).not.toContain('documentation');
  return entries.map((entry) => [entry.operation, entry.keyword, entry.oldPointer, entry.newPointer]);
}
const mirror = (entries: Entry[]) => entries.map(([operation, keyword, a, b]): Entry => [operation, keyword, b, a]);
const rules = (before: Wire, after: Wire) =>
  diffWire(before, after, true)
    .changes.filter((change) => change.classification !== 'documentation')
    .map((change) => [change.operation, change.kind, change.classification, change.keyword, change.newPointer]);

/** Compare the two directions with the expected entries of the first. */
async function expectEntries(kind: Kind, before: unknown, after: unknown, expected: Entry[], options: Options = {}) {
  const [a, b] = [await api(kind, before, options), await api(kind, after, options)];
  expect(documented(a, b)).toEqual(expected);
  expect(documented(b, a)).toEqual(mirror(expected));
}

const header = (description?: string, name = 'X-Trace', rest: Doc = {}) => ({
  name,
  in: 'header',
  schema: text,
  ...(description && { description }),
  ...rest,
});
const server = (url: string, description: string) => ({ url, description });
const A = 'https://a.example.com';
const B = 'https://b.example.com';

const kinds: [Kind, string][] = [
  ['path', '3.1.0'],
  ['path', '3.0.3'],
  ['webhook', '3.1.0'],
  ['callback', '3.1.0'],
  ['callback', '3.0.3'],
];

describe.each(kinds)('a text of a path item (%s, OpenAPI %s)', (kind, openapi) => {
  const root = roots[kind];
  const operation = labels[kind](first[kind]);
  const options = { openapi };
  const two = { openapi, methods: [first[kind], 'put'] };

  it.each(['summary', 'description', 'x-note'])('gives one entry with no operation to a new `%s`', async (key) => {
    const at = `${root}/${key}`;
    await expectEntries(kind, { [key]: 'a' }, { [key]: 'b' }, [[undefined, key, at, at]], options);
  });

  it('gives the pointer of the one document that has the summary', async () => {
    await expectEntries(kind, {}, { summary: 'b' }, [[undefined, 'summary', undefined, `${root}/summary`]], options);
  });

  it('gives one entry to each keyword of the path item', async () => {
    const expected: Entry[] = [
      [undefined, 'summary', `${root}/summary`, `${root}/summary`],
      [undefined, 'description', `${root}/description`, `${root}/description`],
    ];
    await expectEntries(
      kind,
      { summary: 'a', description: 'a' },
      { summary: 'b', description: 'b' },
      expected,
      options,
    );
  });

  it('reads an extension with a list value as one annotation', async () => {
    const samples = (description: string) => ({ 'x-samples': [{ lang: 'curl', description }] });
    const at = `${root}/x-samples`;
    await expectEntries(kind, samples('a'), samples('b'), [[undefined, 'x-samples', at, at]], options);
  });

  it('gives one entry, and not one entry for each operation', async () => {
    const at = `${root}/summary`;
    await expectEntries(kind, { summary: 'a' }, { summary: 'b' }, [[undefined, 'summary', at, at]], two);
    // The verdict with no located entries counts the path item one time.
    const [before, after] = [await api(kind, { summary: 'a' }, two), await api(kind, { summary: 'b' }, two)];
    expect(diffWire(before, after).summary).toEqual({ breaking: 0, additive: 0, documentation: 1 });
  });

  it('gives the entry of the path item beside the entry of an operation', async () => {
    const item = `${root}/summary`;
    const own = `${root}/${first[kind]}/summary`;
    const edited = (summary: string) => ({ ...options, operation: { summary } });
    const [before, after] = [
      await api(kind, { summary: 'a' }, edited('a')),
      await api(kind, { summary: 'b' }, edited('b')),
    ];
    expect(documented(before, after)).toEqual([
      [operation, 'summary', own, own],
      [undefined, 'summary', item, item],
    ]);
  });

  it('gives one entry to each operation with an edit, and one to the path item', async () => {
    const item = `${root}/summary`;
    const edited = (summary: string) => ({ ...two, operation: { summary } });
    const [before, after] = [
      await api(kind, { summary: 'a' }, edited('a')),
      await api(kind, { summary: 'b' }, edited('b')),
    ];
    expect(documented(before, after)).toEqual([
      [operation, 'summary', `${root}/${first[kind]}/summary`, `${root}/${first[kind]}/summary`],
      [labels[kind]('put'), 'summary', `${root}/put/summary`, `${root}/put/summary`],
      [undefined, 'summary', item, item],
    ]);
  });

  it('gives one entry with no operation to the text of a parameter of the path item', async () => {
    const at = `${root}/parameters/0/description`;
    const list = (description: string) => ({ parameters: [header(description)] });
    await expectEntries(kind, list('a'), list('b'), [[undefined, 'description', at, at]], options);
    await expectEntries(kind, list('a'), list('b'), [[undefined, 'description', at, at]], two);
  });

  it('reads the texts in the schema and in the extensions of a parameter of the path item', async () => {
    const at = `${root}/parameters/1`;
    const list = (note: string) => ({
      parameters: [header('a'), { name: 'X-Id', in: 'header', 'x-note': note, schema: { ...text, description: note } }],
    });
    await expectEntries(
      kind,
      list('a'),
      list('b'),
      [
        [undefined, 'x-note', `${at}/x-note`, `${at}/x-note`],
        [undefined, 'description', `${at}/schema/description`, `${at}/schema/description`],
      ],
      options,
    );
  });

  it('pairs the parameters of the path item by location and name', async () => {
    const before = { parameters: [header('a', 'X-A'), header('b', 'X-B')] };
    const after = { parameters: [header('b2', 'x-b'), header('a', 'X-A')] };
    const expected: Entry[] = [
      [undefined, 'description', `${root}/parameters/1/description`, `${root}/parameters/0/description`],
    ];
    await expectEntries(kind, before, after, expected, options);
  });

  // The walk of the `parameters` list pairs by position. It finds no edit
  // here: each position keeps its text. Each name has a new text.
  it('gives each parameter its entry when two names change places and each text stays', async () => {
    const before = { parameters: [header('a', 'X-A'), header('b', 'X-B')] };
    const after = { parameters: [header('a', 'X-B'), header('b', 'X-A')] };
    const expected: Entry[] = [
      [undefined, 'description', `${root}/parameters/0/description`, `${root}/parameters/1/description`],
      [undefined, 'description', `${root}/parameters/1/description`, `${root}/parameters/0/description`],
    ];
    // The other direction has the same two pairs of positions.
    for (const methods of [options, two]) {
      const [a, b] = [await api(kind, before, methods), await api(kind, after, methods)];
      expect(documented(a, b)).toEqual(expected);
      expect(documented(b, a)).toEqual(expected);
    }
  });

  it('gives the entry also when an operation declares the parameter again', async () => {
    const at = `${root}/parameters/0/description`;
    const own = { ...options, operation: { parameters: [header('own')] } };
    const list = (description: string) => ({ parameters: [header(description)] });
    await expectEntries(kind, list('a'), list('b'), [[undefined, 'description', at, at]], own);
  });

  it('gives no text entry to a parameter that one document has', async () => {
    const before = { parameters: [header('a')] };
    const after = { parameters: [header('a'), header('b', 'X-Id')] };
    await expectEntries(kind, before, after, [], options);
  });

  it('gives one entry with no operation to the text of a server of the path item', async () => {
    const at = `${root}/servers/1/description`;
    const list = (description: string) => ({ servers: [server(A, 'A'), server(B, description)] });
    await expectEntries(kind, list('a'), list('b'), [[undefined, 'description', at, at]], options);
    await expectEntries(kind, list('a'), list('b'), [[undefined, 'description', at, at]], two);
  });

  it('gives the text of the path item parameter beside the text of the operation parameter', async () => {
    const own = (description: string) => ({ ...options, operation: { parameters: [header(description, 'X-Own')] } });
    const list = (description: string) => ({ parameters: [header(description)] });
    const [before, after] = [await api(kind, list('a'), own('a')), await api(kind, list('b'), own('b'))];
    const at = `${root}/${first[kind]}/parameters/0/description`;
    const item = `${root}/parameters/0/description`;
    expect(documented(before, after)).toEqual([
      [operation, 'description', at, at],
      [undefined, 'description', item, item],
    ]);
  });
});

describe('a path item of `paths`', () => {
  it('keeps the entry of a rule of a path-level parameter for each operation', async () => {
    const list = (type: string, description: string) => ({
      parameters: [{ name: 'q', in: 'query', description, schema: { type } }],
    });
    const options = { methods: ['get', 'post'] };
    const [before, after] = [
      await api('path', list('string', 'a'), options),
      await api('path', list('integer', 'b'), options),
    ];
    const type = '/paths/~1pets/parameters/0/schema/type';
    expect(rules(before, after)).toEqual([
      ['GET /pets', 'parameter-changed', 'breaking', 'type', type],
      ['POST /pets', 'parameter-changed', 'breaking', 'type', type],
    ]);
    const at = '/paths/~1pets/parameters/0/description';
    expect(documented(before, after)).toEqual([[undefined, 'description', at, at]]);
  });

  it('gives the entries of the document before the entries of the path items', async () => {
    const make = (note: string) =>
      api(
        'path',
        { summary: note, servers: [server(B, note)] },
        {
          operation: { servers: [server('https://c.example.com', note)] },
          root: { info: { title: 'Pets', version: '1', description: note }, servers: [server(A, note)] },
        },
      );
    const same = (keyword: string, at: string, operation?: string): Entry => [operation, keyword, at, at];
    expect(documented(await make('a'), await make('b'))).toEqual([
      same('description', '/paths/~1pets/get/servers/0/description', 'GET /pets'),
      same('description', '/info/description'),
      same('description', '/servers/0/description'),
      same('summary', '/paths/~1pets/summary'),
      same('description', '/paths/~1pets/servers/0/description'),
    ]);
  });

  it('gives one entry to each path item', async () => {
    const two = (summary: string) =>
      api(
        'path',
        { summary },
        {
          root: {
            paths: {
              '/pets': { summary, get: { responses: { 200: ok } } },
              '/owners': { summary, get: { responses: { 200: ok } } },
            },
          },
        },
      );
    expect(documented(await two('a'), await two('b'))).toEqual([
      [undefined, 'summary', '/paths/~1pets/summary', '/paths/~1pets/summary'],
      [undefined, 'summary', '/paths/~1owners/summary', '/paths/~1owners/summary'],
    ]);
  });

  it('pairs the path items of a template with a new parameter name', async () => {
    const slot = (name: string, description: string) => ({
      summary: description,
      parameters: [{ name, in: 'path', required: true, description, schema: text }],
    });
    const before = await api('path', slot('id', 'a'), { path: '/pets/{id}' });
    const after = await api('path', slot('petId', 'b'), { path: '/pets/{petId}' });
    const [old, next] = ['/paths/~1pets~1{id}', '/paths/~1pets~1{petId}'];
    expect(documented(before, after)).toEqual([
      [undefined, 'summary', `${old}/summary`, `${next}/summary`],
      [undefined, 'description', `${old}/parameters/0/description`, `${next}/parameters/0/description`],
    ]);
  });

  it('gives the entry of the path item beside a new operation', async () => {
    const before = await api('path', { summary: 'a' });
    const after = await api('path', { summary: 'b' }, { methods: ['get', 'post'] });
    const at = '/paths/~1pets/summary';
    expect(documented(before, after)).toEqual([[undefined, 'summary', at, at]]);
    expect(rules(before, after)).toEqual([
      ['POST /pets', 'operation-added', 'additive', 'operation', '/paths/~1pets/post'],
    ]);
  });

  // Near miss: no operation of the path item has a pair, so the path item has none.
  it('gives no text entry to a path item with no operation in the two documents', async () => {
    const before = await api('path', { summary: 'a' }, { methods: ['get'] });
    const after = await api('path', { summary: 'b' }, { methods: ['post'] });
    expect(documented(before, after)).toEqual([]);
    expect(rules(before, after).map(([, kind]) => kind)).toEqual(['operation-removed', 'operation-added']);
  });

  // The verdict pairs the parameters of a path item by position, as it
  // pairs the parameters of an operation. A new order is thus a change
  // for the verdict. It is one change of the path item, with no operation.
  it('gives no entry for each operation to parameters in a new order', async () => {
    const two = { methods: ['get', 'post'] };
    const before = await api('path', { parameters: [header('a', 'X-A'), header('b', 'X-B')] }, two);
    const after = await api('path', { parameters: [header('b', 'X-B'), header('a', 'X-A')] }, two);
    const entries = documented(before, after, true);
    expect(entries.length).toBeLessThanOrEqual(1);
    expect(entries.map(([operation]) => operation)).not.toContain('GET /pets');
    expect(entries.map(([operation]) => operation)).not.toContain('POST /pets');
  });
});

describe('a path item behind a reference (OpenAPI 3.1.0)', () => {
  const ref = { $ref: '#/components/pathItems/Pets' };
  const shared = (item: Doc) => ({ components: { pathItems: { Pets: { get: { responses: { 200: ok } }, ...item } } } });
  const used = (item: Doc, paths: Doc = { '/pets': ref }) => api('path', ref, { root: { paths, ...shared(item) } });

  it('gives the pointer of the component', async () => {
    const at = '/components/pathItems/Pets/summary';
    expect(documented(await used({ summary: 'a' }), await used({ summary: 'b' }))).toEqual([
      [undefined, 'summary', at, at],
    ]);
  });

  it('gives one entry when two paths use one component', async () => {
    const paths = { '/pets': ref, '/animals': ref };
    const at = '/components/pathItems/Pets/summary';
    const [before, after] = [await used({ summary: 'a' }, paths), await used({ summary: 'b' }, paths)];
    expect(documented(before, after)).toEqual([[undefined, 'summary', at, at]]);
  });

  it('reads the parameters of the component by location and name', async () => {
    const before = await used({ parameters: [header('a', 'X-A'), header('b', 'X-B')] });
    const after = await used({ parameters: [header('b2', 'X-B'), header('a', 'X-A')] });
    const at = '/components/pathItems/Pets/parameters';
    expect(documented(before, after)).toEqual([
      [undefined, 'description', `${at}/1/description`, `${at}/0/description`],
    ]);
  });

  it('gives each parameter of the component its entry when two names change places', async () => {
    const before = await used({ parameters: [header('a', 'X-A'), header('b', 'X-B')] });
    const after = await used({ parameters: [header('a', 'X-B'), header('b', 'X-A')] });
    const at = '/components/pathItems/Pets/parameters';
    expect(documented(before, after)).toEqual([
      [undefined, 'description', `${at}/0/description`, `${at}/1/description`],
      [undefined, 'description', `${at}/1/description`, `${at}/0/description`],
    ]);
  });

  it('gives the pointer of the path to a keyword beside the reference', async () => {
    const beside = (summary: string) => used({}, { '/pets': { ...ref, summary } });
    const at = '/paths/~1pets/summary';
    expect(documented(await beside('a'), await beside('b'))).toEqual([[undefined, 'summary', at, at]]);
  });

  it('gives each pointer its own document when the path item moves to a component', async () => {
    const inline = await api('path', { summary: 'a' });
    const moved = await used({ summary: 'b' });
    expect(documented(inline, moved)).toEqual([
      [undefined, 'summary', '/paths/~1pets/summary', '/components/pathItems/Pets/summary'],
    ]);
    expect(documented(moved, inline)).toEqual([
      [undefined, 'summary', '/components/pathItems/Pets/summary', '/paths/~1pets/summary'],
    ]);
    // The same text behind the reference is no edit.
    expect(documented(inline, await used({ summary: 'a' }))).toEqual([]);
  });
});

describe('a component behind a reference of a path item', () => {
  const q = { $ref: '#/components/parameters/Q' };
  const shared = (description: string) => ({ components: { parameters: { Q: header(description) } } });

  it.each<Kind>(['path', 'webhook', 'callback'])(
    'gives the edit of the component one entry, for the document (%s)',
    async (kind) => {
      const make = (note: string) => api(kind, { summary: note, parameters: [q] }, { root: shared(note) });
      const component = '/components/parameters/Q/description';
      const summary = `${roots[kind]}/summary`;
      expect(documented(await make('a'), await make('b'))).toEqual([
        [undefined, 'description', component, component],
        [undefined, 'summary', summary, summary],
      ]);
    },
  );

  it('gives each pointer its own document when the parameter moves to a component', async () => {
    const before = await api('path', { parameters: [header('a')] });
    const after = await api('path', { parameters: [q] }, { root: shared('b') });
    expect(documented(before, after)).toEqual([
      [undefined, 'description', '/paths/~1pets/parameters/0/description', '/components/parameters/Q/description'],
    ]);
  });

  it('gives one entry when two operations use one callback component', async () => {
    const make = (summary: string) => {
      const use = { onEvent: { $ref: '#/components/callbacks/Done' } };
      const receiver = { summary, post: { requestBody: json(text), responses: { 204: ok } } };
      const operation = (operationId: string) => ({ operationId, callbacks: use, responses: { 201: ok } });
      return api(
        'path',
        { post: operation('createPet'), put: operation('replacePet') },
        {
          methods: [],
          root: { components: { callbacks: { Done: { [expression]: receiver } } } },
        },
      );
    };
    const at = `/components/callbacks/Done/${expression}/summary`;
    expect(documented(await make('a'), await make('b'))).toEqual([[undefined, 'summary', at, at]]);
  });
});

describe.each<Kind>(['webhook', 'callback'])('a parameter that the API sends (%s)', (kind) => {
  const root = roots[kind];
  const sent = (value: string, description?: string) => ({
    parameters: [
      { name: 'X-Trace', in: 'header', ...(description && { description }), schema: { ...text, default: value } },
    ],
  });
  const at = `${root}/parameters/0`;

  // The API sends the default of the parameter in each operation.
  it('keeps the default of a parameter of the path item with each operation', async () => {
    const two = { methods: ['post', 'put'] };
    const [before, after] = [await api(kind, sent('a'), two), await api(kind, sent('b'), two)];
    expect(documented(before, after)).toEqual([
      [labels[kind]('post'), 'default', `${at}/schema/default`, `${at}/schema/default`],
      [labels[kind]('put'), 'default', `${at}/schema/default`, `${at}/schema/default`],
    ]);
  });

  it('gives the text of the parameter to the path item, and its default to the operation', async () => {
    const [before, after] = [await api(kind, sent('a', 'a')), await api(kind, sent('b', 'b'))];
    expect(documented(before, after)).toEqual([
      [labels[kind]('post'), 'default', `${at}/schema/default`, `${at}/schema/default`],
      [undefined, 'description', `${at}/description`, `${at}/description`],
    ]);
  });

  // The walk of the operation reads the parameters of its path item also.
  it('gives no copy of the text of the path item parameter to an operation with an edit', async () => {
    const edited = (summary: string) => ({ methods: ['post', 'put'], operation: { summary } });
    const list = (description: string) => ({ parameters: [header(description)] });
    const [before, after] = [await api(kind, list('a'), edited('a')), await api(kind, list('b'), edited('b'))];
    expect(documented(before, after)).toEqual([
      [labels[kind]('post'), 'summary', `${root}/post/summary`, `${root}/post/summary`],
      [labels[kind]('put'), 'summary', `${root}/put/summary`, `${root}/put/summary`],
      [undefined, 'description', `${at}/description`, `${at}/description`],
    ]);
  });

  it('gives no copy to an operation with an edit when two names change places', async () => {
    const edited = (summary: string) => ({ operation: { summary } });
    const before = await api(kind, { parameters: [header('a', 'X-A'), header('b', 'X-B')] }, edited('a'));
    const after = await api(kind, { parameters: [header('a', 'X-B'), header('b', 'X-A')] }, edited('b'));
    expect(documented(before, after)).toEqual([
      [labels[kind]('post'), 'summary', `${root}/post/summary`, `${root}/post/summary`],
      [undefined, 'description', `${at}/description`, `${root}/parameters/1/description`],
      [undefined, 'description', `${root}/parameters/1/description`, `${at}/description`],
    ]);
  });

  // Twin: the parameter of the operation keeps its entry with the operation.
  it('keeps the text of a parameter of the operation with the operation', async () => {
    const own = (description: string) => ({ operation: { parameters: [header(description)] } });
    const [before, after] = [await api(kind, {}, own('a')), await api(kind, {}, own('b'))];
    const place = `${root}/post/parameters/0/description`;
    expect(documented(before, after)).toEqual([[labels[kind]('post'), 'description', place, place]]);
  });
});

describe('a value of a path item that is no text and no list', () => {
  const self = { $ref: '#/paths/~1pets/parameters/0' };
  const values: [string, unknown][] = [
    ['true', true],
    ['false', false],
    ['null', null],
    ['a number', 3],
    ['a string', 'x'],
    ['an empty list', []],
    ['an object', { description: 'a' }],
    ['a reference', { $ref: '#/components/parameters/Q' }],
    ['a reference to itself', self],
  ];
  const positions: [string, (value: unknown, summary: string) => Doc][] = [
    ['the `summary`', (value, summary) => ({ summary: value, description: summary })],
    ['the `parameters`', (value, summary) => ({ summary, parameters: value })],
    ['a member of `parameters`', (value, summary) => ({ summary, parameters: [value, header('a')] })],
    ['the `servers`', (value, summary) => ({ summary, servers: value })],
    [
      'the `schema` of a parameter',
      (value, summary) => ({ summary, parameters: [{ name: 'q', in: 'query', schema: value }] }),
    ],
  ];

  // The parser refuses a parameter that refers to itself, so that document has no report.
  const cases = positions
    .flatMap(([position, place]) => values.map(([kind, value]) => [kind, position, place, value] as const))
    .filter(([, position, , value]) => position !== 'a member of `parameters`' || value !== self);
  const root = { components: { parameters: { Q: header('q', 'X-Q') } } };

  it.each(cases)('gives a report for %s as %s', async (_kind, position, place, value) => {
    const key = position === 'the `summary`' ? 'description' : 'summary';
    for (const kind of ['path', 'webhook'] as const) {
      const [before, after] = [
        await api(kind, place(value, 'a'), { root }),
        await api(kind, place(value, 'b'), { root }),
      ];
      const at = `${roots[kind]}/${key}`;
      expect(documented(before, after)).toEqual([[undefined, key, at, at]]);
      expect(documented(after, before)).toEqual([[undefined, key, at, at]]);
      expect(documented(before, before)).toEqual([]);
    }
  });

  it('pairs the entries of `parameters` that are no parameter by position', async () => {
    const before = await api('path', { parameters: [null, { description: 'a' }, header('a'), { description: 'c' }] });
    const after = await api('path', { parameters: [null, header('a'), { description: 'b' }, { description: 'c' }] });
    expect(documented(before, after)).toEqual([
      [undefined, 'description', '/paths/~1pets/parameters/1/description', '/paths/~1pets/parameters/2/description'],
    ]);
  });
});

describe('the keys of the parameters of a path item', () => {
  const keys = (declared: unknown[], template?: string) => pathItemParameterKeys(declared, template);

  it('gives the location and the name, and folds the name of a header', () => {
    expect(
      keys([
        { name: 'X-Trace', in: 'header' },
        { name: 'x-trace', in: 'header' },
        { name: 'Limit', in: 'query' },
        { name: 'limit', in: 'query' },
        { name: 'sid', in: 'cookie' },
      ]),
    ).toEqual(['header:x-trace', 'header:x-trace', 'query:Limit', 'query:limit', 'cookie:sid']);
  });

  it('gives a path parameter the key of its slot in the template', () => {
    const declared = [
      { name: 'petId', in: 'path' },
      { name: 'ownerId', in: 'path' },
      { name: 'other', in: 'path' },
    ];
    expect(keys(declared, '/owners/{ownerId}/pets/{petId}')).toEqual(['path:#2', 'path:#1', 'path:other']);
    // A webhook and a callback have no template.
    expect(keys(declared)).toEqual(['path:petId', 'path:ownerId', 'path:other']);
  });

  it('numbers the entries with no usable name or location in the order of the list', () => {
    const declared = [
      null,
      { name: 'q', in: 'query' },
      { in: 'query' },
      { name: 'q' },
      { name: 3, in: 'query' },
      'x',
      [],
    ];
    expect(keys(declared)).toEqual(['#0', 'query:q', '#1', '#2', '#3', '#4', '#5']);
    expect(keys([])).toEqual([]);
  });
});
