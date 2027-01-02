import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Doc = Record<string, unknown>;
type Wire = Awaited<ReturnType<typeof api>>;
type Entry = [string | undefined, string | undefined, string | undefined, string | undefined];
interface Options {
  openapi?: string;
  /** The scopes of the requirement. `null` gives a scheme that no operation uses. */
  use?: string[] | null;
  /** The place of the requirement. */
  at?: 'document' | 'operation' | 'webhook';
  /** More schemes beside `petAuth`. */
  schemes?: Doc;
}

const ok = { description: 'OK' };
const token = 'https://auth.example.com/token';
const authorize = 'https://auth.example.com/authorize';
const scheme = '/components/securitySchemes/petAuth';
const flows = `${scheme}/flows`;
const kinds = ['implicit', 'password', 'clientCredentials', 'authorizationCode'];

// The parser gives a warning for a scheme that it cannot read.
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Make one OAuth Flow Object with the URLs of its kind. */
function flow(scopes: unknown = { read: 'Read.', write: 'Write.' }, kind = 'clientCredentials', rest: Doc = {}) {
  return {
    ...(kind !== 'password' && kind !== 'clientCredentials' && { authorizationUrl: authorize }),
    ...(kind !== 'implicit' && { tokenUrl: token }),
    scopes,
    ...rest,
  };
}
const oauth = (declared: unknown = { clientCredentials: flow() }, rest: Doc = {}) => ({
  type: 'oauth2',
  flows: declared,
  ...rest,
});
const scoped = (scopes: unknown, kind = 'clientCredentials') => oauth({ [kind]: flow(scopes, kind) });

/** Declare the scheme `petAuth` and one requirement of it. */
async function api(petAuth: unknown, options: Options = {}) {
  const { openapi = '3.1.0', use = ['read'], at = 'document', schemes = {} } = options;
  const security = use ? [{ petAuth: use }] : undefined;
  const own = (place: Options['at']) => at === place && security && { security };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    ...own('document'),
    paths: { '/pets': { get: { operationId: 'listPets', responses: { 200: ok }, ...own('operation') } } },
    ...(at === 'webhook' && { webhooks: { petChanged: { post: { responses: { 204: ok }, ...own('webhook') } } } }),
    components: { securitySchemes: { petAuth, ...schemes } },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

/** List the documentation entries of a report. The verdict and the located
 * entries come from two walks. The two must find a change together, and no
 * entry can have the keyword of the site in place of its own keyword. */
function documented(before: Wire, after: Wire): Entry[] {
  const texts = (detailed: boolean) =>
    diffWire(before, after, detailed).changes.filter((change) => change.classification === 'documentation');
  const entries = texts(true);
  expect(texts(false).length > 0).toBe(entries.length > 0);
  expect(entries.map((entry) => entry.keyword)).not.toContain('documentation');
  return entries.map((entry) => [entry.operation, entry.keyword, entry.oldPointer, entry.newPointer]);
}
const mirror = (entries: Entry[]) => entries.map(([operation, keyword, a, b]): Entry => [operation, keyword, b, a]);
const rules = (before: Wire, after: Wire) =>
  diffWire(before, after, true)
    .changes.filter((change) => change.classification !== 'documentation')
    .map((change) => [change.kind, change.classification, change.keyword, change.oldPointer, change.newPointer]);

/** Compare the two directions with the expected entries of the first. */
async function expectEntries(before: unknown, after: unknown, expected: Entry[], options: Options = {}) {
  const [a, b] = [await api(before, options), await api(after, options)];
  expect(documented(a, b)).toEqual(expected);
  expect(documented(b, a)).toEqual(mirror(expected));
  return [a, b];
}
const same = (keyword: string, at: string): Entry => [undefined, keyword, at, at];

const sites: [string, Options][] = [
  ['a requirement of the document (OpenAPI 3.1.0)', {}],
  ['a requirement of the document (OpenAPI 3.0.3)', { openapi: '3.0.3' }],
  ['a requirement of an operation (OpenAPI 3.1.0)', { at: 'operation' }],
  ['a requirement of an operation (OpenAPI 3.0.3)', { at: 'operation', openapi: '3.0.3' }],
  ['a requirement of a webhook', { at: 'webhook' }],
  ['no requirement (OpenAPI 3.1.0)', { use: null }],
  ['no requirement (OpenAPI 3.0.3)', { use: null, openapi: '3.0.3' }],
];

describe.each(sites)('the text of a scope, with %s', (_, options) => {
  it.each(kinds)('gives one entry with the pointer of the scope in the `%s` flow', async (kind) => {
    const at = `${flows}/${kind}/scopes/read`;
    const [a, b] = await expectEntries(
      scoped({ read: 'a' }, kind),
      scoped({ read: 'b' }, kind),
      [same('scopes', at)],
      options,
    );
    // The text is no rule: the report has no other entry.
    expect(rules(a, b)).toEqual([]);
    expect(diffWire(a, b).summary).toEqual({ breaking: 0, additive: 0, documentation: 1 });
  });

  it('gives one entry to each scope with a new text', async () => {
    const before = scoped({ read: 'a', write: 'a', admin: 'a' });
    const after = scoped({ read: 'b', write: 'b', admin: 'a' });
    const at = `${flows}/clientCredentials/scopes`;
    await expectEntries(before, after, [same('scopes', `${at}/read`), same('scopes', `${at}/write`)], options);
  });

  it('gives one entry to the scope of each flow', async () => {
    const two = (read: string, write: string) =>
      oauth({ clientCredentials: flow({ read }), password: flow({ read: write }, 'password') });
    const expected = [
      same('scopes', `${flows}/clientCredentials/scopes/read`),
      same('scopes', `${flows}/password/scopes/read`),
    ];
    await expectEntries(two('a', 'a'), two('b', 'b'), expected, options);
    await expectEntries(two('a', 'a'), two('a', 'b'), expected.slice(1), options);
  });

  it('gives one entry to a text that was empty', async () => {
    const at = `${flows}/clientCredentials/scopes/read`;
    await expectEntries(scoped({ read: '' }), scoped({ read: 'Read.' }), [same('scopes', at)], options);
  });

  it('gives one entry to a new value of an extension of `flows`', async () => {
    const extended = (note: string) => oauth({ clientCredentials: flow(), 'x-note': note });
    await expectEntries(extended('a'), extended('b'), [same('x-note', `${flows}/x-note`)], options);
  });
});

describe('the name of a scope', () => {
  // The name of a scope is data, also when it is the name of an annotation.
  it.each(['description', 'summary', 'x-read', 'scopes', 'flows', 'deprecated'])(
    'reads the scope `%s` as a name, and its value as the text',
    async (name) => {
      const at = `${flows}/clientCredentials/scopes/${name}`;
      await expectEntries(scoped({ [name]: 'a' }), scoped({ [name]: 'b' }), [same('scopes', at)], { use: [name] });
      // The name alone is no text: the same value gives no entry.
      await expectEntries(scoped({ [name]: 'a' }), scoped({ [name]: 'a' }), [], { use: [name] });
    },
  );

  it('gives no text entry to a scope that one document has', async () => {
    const [a, b] = await expectEntries(scoped({ read: 'Read.' }), scoped({ read: 'Read.', write: 'Write.' }), []);
    expect(rules(a, b)).toEqual([]);
    expect(rules(b, a)).toEqual([]);
  });

  it('gives no text entry to a scope with a new name', async () => {
    const before = scoped({ read: 'Read.', write: 'Write.' });
    // The same text, and another text.
    await expectEntries(before, scoped({ read: 'Read.', 'write:pets': 'Write.' }), []);
    await expectEntries(before, scoped({ read: 'Read.', 'write:pets': 'Write pets.' }), []);
  });

  it('gives no entry to scopes in a new order', async () => {
    await expectEntries(scoped({ read: 'Read.', write: 'Write.' }), scoped({ write: 'Write.', read: 'Read.' }), []);
  });

  it('keeps the entries of a required scope that goes, with no text entry', async () => {
    const options = { use: ['write'] };
    const before = await api(scoped({ read: 'Read.', write: 'Write.' }), options);
    const after = await api(scoped({ read: 'Read.' }), options);
    expect(documented(before, after)).toEqual([]);
    expect(rules(before, after)).toEqual([
      ['security-scheme-modified', 'breaking', 'scopes', `${flows}/clientCredentials/scopes/write`, undefined],
    ]);
  });

  it('keeps the entries of a scope and a requirement with a new name, with no text entry', async () => {
    const before = await api(scoped({ read: 'Read.' }), { use: ['read'] });
    const after = await api(scoped({ 'read:pets': 'Read.' }), { use: ['read:pets'] });
    const at = `${flows}/clientCredentials/scopes`;
    expect(documented(before, after)).toEqual([]);
    expect(rules(before, after)).toEqual([
      ['security-scheme-modified', 'additive', 'scopes', `${at}/read`, undefined],
      ['security-scheme-modified', 'additive', 'scopes', undefined, `${at}/read:pets`],
      ['security-changed', 'breaking', 'security', '/security', '/security'],
    ]);
  });

  it('gives no text entry to the scopes of a flow that one document has', async () => {
    const before = await api(scoped({ read: 'a' }));
    const after = await api(
      oauth({ clientCredentials: flow({ read: 'a' }), password: flow({ read: 'b' }, 'password') }),
    );
    expect(documented(before, after)).toEqual([]);
    expect(rules(before, after)).toEqual([
      ['security-scheme-modified', 'additive', 'flows', undefined, `${flows}/password`],
    ]);
  });

  it('gives no text entry to the scopes of a scheme that one document has', async () => {
    const before = await api(oauth());
    const after = await api(oauth(), { schemes: { otherAuth: oauth() } });
    expect(documented(before, after)).toEqual([]);
    expect(documented(after, before)).toEqual([]);
  });
});

describe('a scheme behind a reference', () => {
  const ref = { $ref: '#/components/securitySchemes/sharedAuth' };
  const shared = '/components/securitySchemes/sharedAuth/flows';

  it.each(['3.1.0', '3.0.3'])('gives the pointer of the scheme that has the text (OpenAPI %s)', async (openapi) => {
    const make = (note: string) =>
      api(ref, {
        openapi,
        schemes: { sharedAuth: oauth({ clientCredentials: flow({ read: note }), 'x-note': note }) },
      });
    expect(documented(await make('a'), await make('b'))).toEqual([
      same('scopes', `${shared}/clientCredentials/scopes/read`),
      same('x-note', `${shared}/x-note`),
    ]);
  });
});

describe('an extension of the `flows` object', () => {
  const extended = (rest: Doc) => oauth({ clientCredentials: flow(), ...rest });

  it('gives the pointer of the one document that has the extension', async () => {
    const expected: Entry[] = [[undefined, 'x-note', undefined, `${flows}/x-note`]];
    await expectEntries(extended({}), extended({ 'x-note': 'a' }), expected);
  });

  it.each([
    ['an object', { description: 'a' }, { description: 'b' }],
    ['a list', [{ description: 'a' }], [{ description: 'b' }]],
    ['a number', 1, 2],
    ['a flow', flow({ read: 'a' }), flow({ read: 'b' })],
  ])('reads %s as the value of the extension', async (_, before, after) => {
    await expectEntries(extended({ 'x-flow': before }), extended({ 'x-flow': after }), [
      same('x-flow', `${flows}/x-flow`),
    ]);
  });

  it('gives one entry to each extension', async () => {
    const expected = [same('x-a', `${flows}/x-a`), same('x-b', `${flows}/x-b`)];
    await expectEntries(
      extended({ 'x-a': 1, 'x-b': 1, 'x-c': 1 }),
      extended({ 'x-a': 2, 'x-b': 2, 'x-c': 1 }),
      expected,
    );
  });

  it('gives one entry to the extension at each level of the scheme', async () => {
    const levels = (note: string) =>
      oauth({ clientCredentials: flow(undefined, undefined, { 'x-note': note }), 'x-note': note }, { 'x-note': note });
    await expectEntries(levels('a'), levels('b'), [
      same('x-note', `${flows}/clientCredentials/x-note`),
      same('x-note', `${flows}/x-note`),
      same('x-note', `${scheme}/x-note`),
    ]);
  });

  it('keeps the entry of a new flow beside the entry of the extension', async () => {
    const before = await api(extended({ 'x-note': 'a' }));
    const after = await api(extended({ password: flow(undefined, 'password'), 'x-note': 'b' }));
    expect(documented(before, after)).toEqual([same('x-note', `${flows}/x-note`)]);
    expect(rules(before, after)).toEqual([
      ['security-scheme-modified', 'additive', 'flows', undefined, `${flows}/password`],
    ]);
  });

  // The compatibility check reads no flow from an extension.
  it('gives no rule entry to an extension that has the form of a flow', async () => {
    const before = await api(extended({ 'x-flow': flow({ read: 'a' }) }));
    const after = await api(
      extended({ 'x-flow': flow({ read: 'b' }, 'clientCredentials', { tokenUrl: 'https://b.example.com' }) }),
    );
    expect(rules(before, after)).toEqual([]);
    expect(documented(before, after)).toEqual([same('x-flow', `${flows}/x-flow`)]);
  });
});

describe('a text of a scope beside a rule edit of the scheme', () => {
  // The located entries of a scheme change list each difference of the
  // scheme. A text difference is one of them, with the verdict "additive".
  // That entry stays. The documentation entry names the same pointers.
  it('keeps the additive entry of the scheme change, and adds the documentation entry', async () => {
    const before = await api(scoped({ read: 'a' }));
    const after = await api(
      oauth({ clientCredentials: flow({ read: 'b' }, 'clientCredentials', { tokenUrl: 'https://b.example.com' }) }),
    );
    const at = `${flows}/clientCredentials`;
    expect(rules(before, after)).toEqual([
      ['security-scheme-modified', 'breaking', 'tokenUrl', `${at}/tokenUrl`, `${at}/tokenUrl`],
      ['security-scheme-modified', 'additive', 'scopes', `${at}/scopes/read`, `${at}/scopes/read`],
    ]);
    expect(documented(before, after)).toEqual([same('scopes', `${at}/scopes/read`)]);
  });

  it('gives the text entry beside a description edit of the scheme', async () => {
    const make = (note: string) => api(oauth({ clientCredentials: flow({ read: note }) }, { description: note }));
    expect(documented(await make('a'), await make('b'))).toEqual([
      same('scopes', `${flows}/clientCredentials/scopes/read`),
      same('description', `${scheme}/description`),
    ]);
  });
});

describe('a value of a scope that is no text', () => {
  const at = `${flows}/clientCredentials/scopes/read`;

  // OpenAPI gives a string to each scope. Two objects stay declarations.
  it('reads two objects as declarations', async () => {
    const before = scoped({ read: { description: 'a' } });
    const after = scoped({ read: { description: 'b' } });
    await expectEntries(before, after, [same('description', `${at}/description`)]);
  });

  it.each([
    ['a text and an object', 'Read.', { description: 'Read.' }],
    ['a text and a number', 'Read.', 3],
    ['null and a text', null, 'Read.'],
    ['two lists', ['a'], ['b']],
    ['true and false', true, false],
  ])('reads %s as two texts', async (_, before, after) => {
    await expectEntries(scoped({ read: before }), scoped({ read: after }), [same('scopes', at)]);
  });

  const self = { $ref: '#/components/securitySchemes/petAuth' };
  const values: [string, unknown][] = [
    ['true', true],
    ['false', false],
    ['null', null],
    ['a number', 3],
    ['a string', 'x'],
    ['a list', ['x']],
    ['an object', { description: 'x' }],
    ['a reference to the scheme itself', self],
  ];
  const positions: [string, (value: unknown, note: string) => unknown][] = [
    ['the value of a second scope', (value, note) => scoped({ read: note, odd: value })],
    [
      'the `scopes` map',
      (value, note) => oauth({ clientCredentials: flow(value), password: flow({ read: note }, 'password') }),
    ],
    ['one flow', (value, note) => oauth({ clientCredentials: flow({ read: note }), password: value })],
    ['the `flows` object', (value, note) => oauth(value, { description: note })],
  ];
  const cases = positions.flatMap(([position, place]) =>
    values.map(([kind, value]) => [kind, position, place, value] as const),
  );

  // The edit is one text beside the value. The value has no edit.
  it.each(cases)('gives a report for %s as %s', async (_kind, position, place, value) => {
    const [before, after] = [await api(place(value, 'a'), { use: [] }), await api(place(value, 'b'), { use: [] })];
    const keyword = position === 'the `flows` object' ? 'description' : 'scopes';
    for (const [a, b] of [
      [before, after],
      [after, before],
    ]) {
      expect(documented(a, b).map(([, entry]) => entry)).toEqual([keyword]);
    }
    expect(documented(before, before)).toEqual([]);
  });
});
