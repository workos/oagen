import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Doc = Record<string, unknown>;
type Wire = Awaited<ReturnType<typeof api>>;
interface Parts {
  openapi?: string;
  /** Keys of the document. */
  root?: Doc;
  /** Keys of the operation `GET /pets`. */
  operation?: Doc;
  /** Keys of the path item `/pets`. */
  item?: Doc;
  components?: Doc;
}

const ok = { description: 'OK' };
const text = { type: 'string' };
const none = { breaking: 0, additive: 0, documentation: 0 };
const one = { breaking: 0, additive: 0, documentation: 1 };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const get = '/paths/~1pets/get';
const schemaAt = (site: string) => `${site}/content/application~1json/schema`;

async function api({ openapi = '3.1.0', root = {}, operation = {}, item = {}, components }: Parts) {
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { ...item, get: { operationId: 'listPets', responses: { 200: ok }, ...operation } } },
    ...root,
    ...(components && { components }),
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

const located = (before: Wire, after: Wire) =>
  diffWire(before, after, true).changes.map((change) => [
    change.operation,
    change.kind,
    change.classification,
    change.keyword,
    change.oldPointer,
    change.newPointer,
  ]);

/** Give the summary of the report with located entries. The report with
 * no located entries must count the same documentation verdicts. */
function summary(before: Wire, after: Wire) {
  const plain = diffWire(before, after).summary;
  const detailed = diffWire(before, after, true);
  expect(detailed.changes.map((change) => change.keyword)).not.toContain('documentation');
  expect(plain.documentation > 0).toBe(detailed.summary.documentation > 0);
  return detailed.summary;
}

const flow = { tokenUrl: 'https://auth.example.com/token', scopes: { read: 'Read.', write: 'Write.' } };
const oauth = { type: 'oauth2', flows: { clientCredentials: flow } };
// Each name is an annotation keyword at a declaration. In a Security
// Requirement Object it is the name of a scheme.
const names = [
  'description',
  'summary',
  'title',
  'tags',
  'deprecated',
  'externalDocs',
  'example',
  'examples',
  'x-api-key',
];

describe.each(['3.1.0', '3.0.3'])('a scheme name in `security` (OpenAPI %s)', (openapi) => {
  it.each(names)('reads `%s` in the `security` of the document as a scheme name', async (name) => {
    const secured = (scopes: string[]) =>
      api({ openapi, root: { security: [{ [name]: scopes }] }, components: { securitySchemes: { [name]: oauth } } });
    const [before, after] = [await secured(['read']), await secured(['read', 'write'])];
    const entry = (classification: string) => [
      ['GET /pets', 'security-changed', classification, 'security', '/security', '/security'],
    ];
    expect(located(before, after)).toEqual(entry('breaking'));
    expect(located(after, before)).toEqual(entry('additive'));
    expect(summary(before, after)).toEqual({ breaking: 1, additive: 0, documentation: 0 });
    expect(summary(after, before)).toEqual({ breaking: 0, additive: 1, documentation: 0 });
  });

  it.each(names)('reads `%s` in the `security` of an operation as a scheme name', async (name) => {
    const secured = (scopes: string[]) =>
      api({
        openapi,
        operation: { security: [{ [name]: scopes }] },
        components: { securitySchemes: { [name]: oauth } },
      });
    const [before, after] = [await secured(['read']), await secured(['read', 'write'])];
    const at = `${get}/security`;
    expect(located(before, after)).toEqual([['GET /pets', 'security-changed', 'breaking', 'security', at, at]]);
    expect(located(after, before)).toEqual([['GET /pets', 'security-changed', 'additive', 'security', at, at]]);
    expect(summary(before, after).documentation).toBe(0);
  });

  it('reads the name in the `security` of a callback as a scheme name', async () => {
    const receiver = (scopes: string[]) => ({
      post: { requestBody: json(text), responses: { 204: ok }, security: [{ description: scopes }] },
    });
    const secured = (scopes: string[]) =>
      api({
        openapi,
        operation: { callbacks: { onEvent: { '{$request.query.url}': receiver(scopes) } } },
        components: { securitySchemes: { description: oauth } },
      });
    const [before, after] = [await secured(['read']), await secured(['read', 'write'])];
    const operation = 'GET /pets callback onEvent POST {$request.query.url}';
    const at = `${get}/callbacks/onEvent/{$request.query.url}/post/security`;
    // The API sends the callback, so it presents the credential.
    expect(located(before, after)).toEqual([[operation, 'security-changed', 'additive', 'security', at, at]]);
    expect(located(after, before)).toEqual([[operation, 'security-changed', 'breaking', 'security', at, at]]);
    expect(summary(before, after).documentation).toBe(0);
  });

  it('reads two names of one requirement as two scheme names', async () => {
    const secured = (scopes: string[]) =>
      api({
        openapi,
        root: { security: [{ petAuth: ['read'], description: scopes }] },
        components: { securitySchemes: { petAuth: oauth, description: oauth } },
      });
    const [before, after] = [await secured(['read']), await secured(['read', 'write'])];
    expect(summary(before, after)).toEqual({ breaking: 1, additive: 0, documentation: 0 });
    expect(summary(after, before)).toEqual({ breaking: 0, additive: 1, documentation: 0 });
  });

  // Near miss: the text of the scheme itself is an annotation.
  it('keeps the entry of a description of a scheme with the name `description`', async () => {
    const key = (description: string) => ({ type: 'apiKey', in: 'header', name: 'X-Key', description });
    const secured = (description: string) =>
      api({
        openapi,
        root: { security: [{ description: [] }] },
        components: { securitySchemes: { description: key(description) } },
      });
    const at = '/components/securitySchemes/description/description';
    expect(located(await secured('a'), await secured('b'))).toEqual([
      [undefined, 'documentation-changed', 'documentation', 'description', at, at],
    ]);
  });
});

it('reads the name in the `security` of a webhook as a scheme name', async () => {
  const secured = (scopes: string[]) =>
    api({
      root: {
        webhooks: { petChanged: { post: { responses: { 204: ok }, security: [{ description: scopes }] } } },
      },
      components: { securitySchemes: { description: oauth } },
    });
  const [before, after] = [await secured(['read']), await secured(['read', 'write'])];
  const at = '/webhooks/petChanged/post/security';
  const operation = 'webhook petChanged POST';
  expect(located(before, after)).toEqual([[operation, 'security-changed', 'additive', 'security', at, at]]);
  expect(located(after, before)).toEqual([[operation, 'security-changed', 'breaking', 'security', at, at]]);
  expect(summary(before, after).documentation).toBe(0);
});

// A key in the value of `enum`, `const` or `default` is data. The edits
// below change only such a key, in a list value.
const data: [string, string, string][] = [
  ['enum', 'description', '3.1.0'],
  ['enum', 'x-note', '3.0.3'],
  ['const', 'description', '3.1.0'],
  ['default', 'title', '3.1.0'],
  ['default', 'summary', '3.0.3'],
];
const places: [string, (schema: Doc) => Doc][] = [
  ['the component', (schema) => schema],
  ['a property of the component', (schema) => ({ type: 'object', properties: { kind: schema } })],
  ['an `allOf` member of the component', (schema) => ({ allOf: [schema] })],
  ['an `anyOf` member of the component', (schema) => ({ anyOf: [schema, text] })],
  ['the `items` of the component', (schema) => ({ type: 'array', items: schema })],
];

describe.each(data)('an object in `%s` with the key `%s` (OpenAPI %s)', (keyword, key, openapi) => {
  const value = (text: string) => ({ [keyword]: [{ [key]: text }] });

  it.each(places)('gives no documentation entry in %s that no operation uses', async (_, place) => {
    const unused = (text: string) => api({ openapi, components: { schemas: { Pet: place(value(text)) } } });
    const [before, after] = [await unused('a'), await unused('b')];
    expect(summary(before, after)).toEqual(none);
    expect(summary(after, before)).toEqual(none);
  });

  it.each(places)('gives only the entry of the data in %s that a request uses', async (_, place) => {
    const used = (text: string) =>
      api({
        openapi,
        operation: { requestBody: json({ $ref: '#/components/schemas/Pet' }) },
        components: { schemas: { Pet: place(value(text)) } },
      });
    const [before, after] = [await used('a'), await used('b')];
    for (const [a, b] of [
      [before, after],
      [after, before],
    ]) {
      expect(summary(a, b).documentation).toBe(0);
      for (const [, kind, , entry] of located(a, b)) expect([kind, entry]).toEqual(['request-body-changed', keyword]);
    }
  });

  // Near miss: the same key beside the keyword is an annotation.
  it.each(places)('keeps the entry of the annotation beside the data in %s', async (name, place) => {
    const described = (text: string) =>
      api({ openapi, components: { schemas: { Pet: place({ [keyword]: [{ [key]: 'a' }], [key]: text }) } } });
    const [before, after] = [await described('a'), await described('b')];
    expect(summary(before, after)).toEqual(one);
    const at = located(before, after)[0][5];
    expect(located(before, after)).toEqual([[undefined, 'documentation-changed', 'documentation', key, at, at]]);
    expect(at).toMatch(
      name === 'the component' ? /^\/components\/schemas\/Pet\/[^/]+$/ : /^\/components\/schemas\/Pet\/.+\//,
    );
  });
});

it('gives the same result for data in a component and in a request schema', async () => {
  const value = (text: string) => ({ const: [{ description: text }] });
  const inline = (text: string) => api({ operation: { requestBody: json(value(text)) } });
  const shared = (text: string) =>
    api({
      operation: { requestBody: json({ $ref: '#/components/schemas/Pet' }) },
      components: { schemas: { Pet: value(text) } },
    });
  const expected = { breaking: 1, additive: 0, documentation: 0 };
  expect(summary(await inline('a'), await inline('b'))).toEqual(expected);
  expect(summary(await shared('a'), await shared('b'))).toEqual(expected);
});

describe('the lists of schemas', () => {
  const member = (description: string) => ({ ...text, description });
  const lists: [string, string, (member: Doc) => Doc][] = [
    ['allOf', '3.1.0', (schema) => ({ allOf: [schema] })],
    ['allOf', '3.0.3', (schema) => ({ allOf: [schema] })],
    ['anyOf', '3.1.0', (schema) => ({ anyOf: [text, schema] })],
    ['anyOf', '3.0.3', (schema) => ({ anyOf: [text, schema] })],
    ['oneOf', '3.1.0', (schema) => ({ oneOf: [schema] })],
    ['oneOf', '3.0.3', (schema) => ({ oneOf: [schema] })],
    ['prefixItems', '3.1.0', (schema) => ({ type: 'array', prefixItems: [schema] })],
  ];
  const index = (key: string) => (key === 'anyOf' ? 1 : 0);

  it.each(lists)('follows the members of `%s` in a component (OpenAPI %s)', async (key, openapi, wrap) => {
    const unused = (description: string) =>
      api({ openapi, components: { schemas: { Pet: wrap(member(description)) } } });
    const used = (description: string) =>
      api({
        openapi,
        operation: { requestBody: json({ $ref: '#/components/schemas/Pet' }) },
        components: { schemas: { Pet: wrap(member(description)) } },
      });
    const at = `/components/schemas/Pet/${key}/${index(key)}/description`;
    const expected = [[undefined, 'documentation-changed', 'documentation', 'description', at, at]];
    for (const make of [unused, used]) {
      const [before, after] = [await make('a'), await make('b')];
      expect(located(before, after)).toEqual(expected);
      expect(summary(before, after)).toEqual(one);
    }
  });

  it.each(lists)('follows the members of `%s` in a request and a response (OpenAPI %s)', async (key, openapi, wrap) => {
    const request = (description: string) =>
      api({ openapi, operation: { requestBody: json(wrap(member(description))) } });
    const response = (description: string) =>
      api({ openapi, operation: { responses: { 200: { ...ok, ...json(wrap(member(description))) } } } });
    const sites: [typeof request, string][] = [
      [request, schemaAt(`${get}/requestBody`)],
      [response, schemaAt(`${get}/responses/200`)],
    ];
    for (const [make, site] of sites) {
      const [before, after] = [await make('a'), await make('b')];
      const at = `${site}/${key}/${index(key)}/description`;
      expect(located(before, after)).toEqual([
        ['GET /pets', 'documentation-changed', 'documentation', 'description', at, at],
      ]);
      expect(summary(before, after)).toEqual(one);
    }
  });

  it('follows a list in a member of a list', async () => {
    const nested = (description: string) =>
      api({ components: { schemas: { Pet: { allOf: [{ anyOf: [member(description), { type: 'integer' }] }] } } } });
    const at = '/components/schemas/Pet/allOf/0/anyOf/0/description';
    expect(located(await nested('a'), await nested('b'))).toEqual([
      [undefined, 'documentation-changed', 'documentation', 'description', at, at],
    ]);
  });

  it('follows the `parameters` list of an operation and the `parameters` map of the components', async () => {
    const parameter = (name: string, description: string) => ({ name, in: 'query', description, schema: text });
    const listed = (description: string) =>
      api({ operation: { parameters: [parameter('q', 'a'), parameter('r', description)] } });
    const at = `${get}/parameters/1/description`;
    expect(located(await listed('a'), await listed('b'))).toEqual([
      ['GET /pets', 'documentation-changed', 'documentation', 'description', at, at],
    ]);
    const shared = (description: string) =>
      api({
        operation: { parameters: [{ $ref: '#/components/parameters/Q' }] },
        components: { parameters: { Q: parameter('q', description) } },
      });
    const component = '/components/parameters/Q/description';
    expect(located(await shared('a'), await shared('b'))).toEqual([
      [undefined, 'documentation-changed', 'documentation', 'description', component, component],
    ]);
  });
});

describe('an annotation with a list value', () => {
  const samples = (description: string) => [{ lang: 'curl', description }];
  // The site, and the pointer and the operation of its entry.
  const sites: [string, (value: unknown) => Parts, string, string | undefined][] = [
    ['the document', (value) => ({ root: { 'x-groups': value } }), '/x-groups', undefined],
    ['an operation', (value) => ({ operation: { 'x-samples': value } }), `${get}/x-samples`, 'GET /pets'],
    [
      'an operation (OpenAPI 3.0.3)',
      (value) => ({ openapi: '3.0.3', operation: { 'x-samples': value } }),
      `${get}/x-samples`,
      'GET /pets',
    ],
    [
      'a parameter',
      (value) => ({ operation: { parameters: [{ name: 'q', in: 'query', schema: text, 'x-samples': value }] } }),
      `${get}/parameters/0/x-samples`,
      'GET /pets',
    ],
    [
      'a response',
      (value) => ({ operation: { responses: { 200: { ...ok, 'x-samples': value } } } }),
      `${get}/responses/200/x-samples`,
      'GET /pets',
    ],
    [
      'a request schema',
      (value) => ({ operation: { requestBody: json({ ...text, 'x-values': value }) } }),
      `${schemaAt(`${get}/requestBody`)}/x-values`,
      'GET /pets',
    ],
    [
      'a response schema',
      (value) => ({ operation: { responses: { 200: { ...ok, ...json({ ...text, 'x-values': value }) } } } }),
      `${schemaAt(`${get}/responses/200`)}/x-values`,
      'GET /pets',
    ],
    [
      'a component schema',
      (value) => ({ components: { schemas: { Pet: { ...text, 'x-values': value } } } }),
      '/components/schemas/Pet/x-values',
      undefined,
    ],
    [
      'a property of a component schema',
      (value) => ({
        components: { schemas: { Pet: { type: 'object', properties: { kind: { ...text, 'x-values': value } } } } },
      }),
      '/components/schemas/Pet/properties/kind/x-values',
      undefined,
    ],
  ];

  // The value of an extension is the annotation. An edit in an object of
  // its list is an edit of the annotation.
  it.each(sites)('reads the list of an extension of %s as one annotation', async (_, place, at, operation) => {
    const [before, after] = [await api(place(samples('a'))), await api(place(samples('b')))];
    const keyword = at.slice(at.lastIndexOf('/') + 1);
    const expected = [[operation, 'documentation-changed', 'documentation', keyword, at, at]];
    expect(located(before, after)).toEqual(expected);
    expect(located(after, before)).toEqual(expected);
    expect(summary(before, after)).toEqual(one);
  });

  it('reads the list of `examples` in a schema as one annotation', async () => {
    const schema = (description: string) =>
      api({ operation: { requestBody: json({ type: 'object', examples: [{ description }] }) } });
    const at = `${schemaAt(`${get}/requestBody`)}/examples`;
    expect(located(await schema('a'), await schema('b'))).toEqual([
      ['GET /pets', 'documentation-changed', 'documentation', 'examples', at, at],
    ]);
  });

  it('reads the `tags` of an operation as one annotation', async () => {
    const tagged = (tags: string[]) => api({ operation: { tags } });
    const at = `${get}/tags`;
    expect(located(await tagged(['pets']), await tagged(['pets', 'store']))).toEqual([
      ['GET /pets', 'documentation-changed', 'documentation', 'tags', at, at],
    ]);
  });
});

describe('a list that OpenAPI does not define as a list of declarations', () => {
  // `items` is one schema in OpenAPI 3.0.3 and in 3.1.0. The parser and the
  // compatibility check read no schema from a list there.
  it('gives no entry to a description below a list in `items`', async () => {
    const tuple = (description: string) =>
      api({ operation: { requestBody: json({ type: 'array', items: [{ ...text, description }] }) } });
    const [before, after] = [await tuple('a'), await tuple('b')];
    expect(summary(before, after)).toEqual(none);
    expect(summary(after, before)).toEqual(none);
  });

  it('gives no entry to a description below a list of a keyword that OpenAPI does not define', async () => {
    const custom = (description: string) => api({ operation: { samples: [{ lang: 'curl', description }] } });
    const [before, after] = [await custom('a'), await custom('b')];
    expect(summary(before, after)).toEqual(none);
    expect(summary(after, before)).toEqual(none);
  });
});
