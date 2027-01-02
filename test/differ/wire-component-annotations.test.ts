import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Doc = Record<string, unknown>;

const text = { type: 'string' };
const ok = { description: 'OK' };
const json = (schema: Doc) => ({ 'application/json': { schema } });
const body = (schema: Doc) => ({ required: true, content: json(schema) });
const reply = (schema: Doc) => ({ ...ok, content: json(schema) });
const pet = { $ref: '#/components/schemas/Pet' };
const described = (description: string, rest: Doc = { type: 'object' }) => ({ ...rest, description });

async function api(parts: Doc, openapi = '3.1.0') {
  const doc = { openapi, info: { title: 'Pets', version: '1' }, paths: {}, ...parts };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

/** List the operation, the keyword and the two pointers of each entry. */
const entries = (report: ReturnType<typeof diffWire>) =>
  report.changes.map((change) => [change.operation, change.keyword, change.oldPointer, change.newPointer]);
const documentation = (count: number) => ({ breaking: 0, additive: 0, documentation: count });

const G = '/paths/~1pets/get';
const P = '/paths/~1pets/post';
const H = '/webhooks/petChanged/post';
const hook = 'webhook petChanged POST';
const paths = (method: string, operation: Doc) => ({ paths: { '/pets': { [method]: operation } } });
const webhooks = (operation: Doc, item: Doc = {}) => ({ webhooks: { petChanged: { ...item, post: operation } } });

interface Site {
  name: string;
  operation: string;
  /** The pointer of the annotation that the operation declares. */
  own: string;
  /** The pointer of the annotation that the component declares. */
  component: string;
  /** Make a document with one text in the component and one at the operation. */
  document: (shared: string, own: string) => Doc;
  /** OpenAPI 3.0.3 has no such document. */
  latest?: boolean;
}

const query = (name: string, description: string) => ({ name, in: 'query', description, schema: text });
const sent = (name: string, description: string) => ({ name, in: 'header', description, schema: text });
const header = (description: string) => ({ description, schema: text });
const trace = { $ref: '#/components/headers/Trace' };
const photo = { type: 'object', properties: { photo: { type: 'string', format: 'binary' } } };
const callback = '/callbacks/done/{$request.body#~1url}/post';

const sites: Site[] = [
  {
    name: 'a response schema',
    operation: 'GET /pets',
    own: `${G}/description`,
    component: '/components/schemas/Pet/description',
    document: (shared, own) => ({
      ...paths('get', { description: own, responses: { 200: reply(pet) } }),
      components: { schemas: { Pet: described(shared) } },
    }),
  },
  {
    name: 'a request schema',
    operation: 'POST /pets',
    own: `${P}/description`,
    component: '/components/schemas/Pet/description',
    document: (shared, own) => ({
      ...paths('post', { description: own, requestBody: body(pet), responses: { 204: ok } }),
      components: { schemas: { Pet: described(shared) } },
    }),
  },
  {
    name: 'a property of an inline schema',
    operation: 'GET /pets',
    own: `${G}/responses/200/content/application~1json/schema/properties/note/description`,
    component: '/components/schemas/Pet/description',
    document: (shared, own) => ({
      ...paths('get', {
        responses: { 200: reply({ type: 'object', properties: { pet, note: described(own, text) } }) },
      }),
      components: { schemas: { Pet: described(shared) } },
    }),
  },
  {
    name: 'a member of an allOf list',
    operation: 'POST /pets',
    own: `${P}/requestBody/content/application~1json/schema/allOf/1/description`,
    component: '/components/schemas/Pet/description',
    document: (shared, own) => ({
      ...paths('post', { requestBody: body({ allOf: [pet, described(own)] }), responses: { 204: ok } }),
      components: { schemas: { Pet: described(shared) } },
    }),
  },
  {
    name: 'a branch of a union',
    operation: 'GET /pets',
    own: `${G}/responses/200/content/application~1json/schema/anyOf/1/description`,
    component: '/components/schemas/Pet/description',
    document: (shared, own) => ({
      ...paths('get', { responses: { 200: reply({ anyOf: [pet, described(own)] }) } }),
      components: { schemas: { Pet: described(shared) } },
    }),
  },
  {
    name: 'a component behind a component',
    operation: 'GET /pets',
    own: `${G}/description`,
    component: '/components/schemas/Owner/description',
    document: (shared, own) => ({
      ...paths('get', { description: own, responses: { 200: reply(pet) } }),
      components: {
        schemas: {
          Pet: { type: 'object', properties: { owner: { $ref: '#/components/schemas/Owner' } } },
          Owner: described(shared),
        },
      },
    }),
  },
  {
    name: 'a chain of references',
    operation: 'GET /pets',
    own: `${G}/description`,
    component: '/components/schemas/Owner/description',
    document: (shared, own) => ({
      ...paths('get', { description: own, responses: { 200: reply(pet) } }),
      components: { schemas: { Pet: { $ref: '#/components/schemas/Owner' }, Owner: described(shared) } },
    }),
  },
  {
    name: 'a parameter',
    operation: 'GET /pets',
    own: `${G}/parameters/1/description`,
    component: '/components/parameters/Q/description',
    document: (shared, own) => ({
      ...paths('get', { parameters: [{ $ref: '#/components/parameters/Q' }, query('r', own)], responses: { 200: ok } }),
      components: { parameters: { Q: query('q', shared) } },
    }),
  },
  {
    name: 'a response header',
    operation: 'GET /pets',
    own: `${G}/responses/200/headers/X-Own/description`,
    component: '/components/headers/Trace/description',
    document: (shared, own) => ({
      ...paths('get', { responses: { 200: { ...ok, headers: { 'X-Trace': trace, 'X-Own': header(own) } } } }),
      components: { headers: { Trace: header(shared) } },
    }),
  },
  {
    name: 'a header of a form part',
    operation: 'POST /pets',
    own: `${P}/requestBody/content/multipart~1form-data/encoding/photo/headers/X-Own/description`,
    component: '/components/headers/Trace/description',
    document: (shared, own) => {
      const encoding = { photo: { headers: { 'X-Trace': trace, 'X-Own': header(own) } } };
      const requestBody = { required: true, content: { 'multipart/form-data': { schema: photo, encoding } } };
      return {
        ...paths('post', { requestBody, responses: { 204: ok } }),
        components: { headers: { Trace: header(shared) } },
      };
    },
  },
  {
    name: 'a response',
    operation: 'GET /pets',
    own: `${G}/description`,
    component: '/components/responses/Pets/description',
    document: (shared, own) => ({
      ...paths('get', { description: own, responses: { 200: { $ref: '#/components/responses/Pets' } } }),
      components: { responses: { Pets: { description: shared } } },
    }),
  },
  {
    name: 'a header of a component response',
    operation: 'GET /pets',
    own: `${G}/description`,
    component: '/components/headers/Trace/description',
    document: (shared, own) => ({
      ...paths('get', { description: own, responses: { 200: { $ref: '#/components/responses/Pets' } } }),
      components: { responses: { Pets: { ...ok, headers: { 'X-Trace': trace } } }, headers: { Trace: header(shared) } },
    }),
  },
  {
    name: 'a request body',
    operation: 'POST /pets',
    own: `${P}/description`,
    component: '/components/requestBodies/Pet/description',
    document: (shared, own) => ({
      ...paths('post', {
        description: own,
        requestBody: { $ref: '#/components/requestBodies/Pet' },
        responses: { 204: ok },
      }),
      components: { requestBodies: { Pet: { ...body(text), description: shared } } },
    }),
  },
  {
    name: 'a callback payload',
    operation: 'POST /pets callback done POST {$request.body#/url}',
    own: `${P}${callback}/description`,
    component: '/components/schemas/Pet/description',
    document: (shared, own) => {
      const receiver = { post: { description: own, requestBody: body(pet), responses: { 204: ok } } };
      const callbacks = { done: { '{$request.body#/url}': receiver } };
      return {
        ...paths('post', { requestBody: body(text), callbacks, responses: { 204: ok } }),
        components: { schemas: { Pet: described(shared) } },
      };
    },
  },
  {
    name: 'a webhook payload',
    operation: hook,
    own: `${H}/description`,
    component: '/components/schemas/Pet/description',
    latest: true,
    document: (shared, own) => ({
      ...webhooks({ description: own, requestBody: body(pet), responses: { 204: ok } }),
      components: { schemas: { Pet: described(shared) } },
    }),
  },
  {
    name: 'a webhook reply',
    operation: hook,
    own: `${H}/description`,
    component: '/components/schemas/Pet/description',
    latest: true,
    document: (shared, own) => ({
      ...webhooks({ description: own, requestBody: body(text), responses: { 200: reply(pet) } }),
      components: { schemas: { Pet: described(shared) } },
    }),
  },
  {
    name: 'a webhook parameter',
    operation: hook,
    own: `${H}/description`,
    component: '/components/parameters/Q/description',
    latest: true,
    document: (shared, own) => ({
      ...webhooks({
        description: own,
        parameters: [{ $ref: '#/components/parameters/Q' }],
        requestBody: body(text),
        responses: { 204: ok },
      }),
      components: { parameters: { Q: sent('X-Q', shared) } },
    }),
  },
  {
    name: 'a parameter of a webhook path item',
    operation: hook,
    own: `${H}/description`,
    component: '/components/parameters/Q/description',
    latest: true,
    document: (shared, own) => ({
      ...webhooks(
        { description: own, requestBody: body(text), responses: { 204: ok } },
        { parameters: [{ $ref: '#/components/parameters/Q' }] },
      ),
      components: { parameters: { Q: sent('X-Q', shared) } },
    }),
  },
  {
    // The operation is below `components` here, and it is no shared component.
    name: 'an operation of a path item component',
    operation: 'GET /pets',
    own: '/components/pathItems/Pets/get/description',
    component: '/components/schemas/Pet/description',
    latest: true,
    document: (shared, own) => ({
      paths: { '/pets': { $ref: '#/components/pathItems/Pets' } },
      components: {
        schemas: { Pet: described(shared) },
        pathItems: { Pets: { get: { description: own, responses: { 200: reply(pet) } } } },
      },
    }),
  },
];

const versions = ['3.1.0', '3.0.3'].flatMap((openapi) =>
  sites.filter((site) => openapi === '3.1.0' || !site.latest).map((site) => [site.name, openapi, site] as const),
);

describe.each(versions)('an annotation of a component behind %s (%s)', (_, openapi, site) => {
  const { operation, own, component } = site;
  const make = (shared: string, text: string) => api(site.document(shared, text), openapi);
  const ofOperation = [operation, 'description', own, own];
  const ofDocument = [undefined, 'description', component, component];

  it('has one entry, for the document, beside an edit of the operation', async () => {
    const before = await make('a', 'a');
    const after = await make('b', 'b');
    for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
      expect(entries(report)).toEqual([ofOperation, ofDocument]);
      expect(report.summary).toEqual(documentation(2));
    }
    // Each entry has its verdict: one for the operation, one for the document.
    expect(diffWire(before, after).summary).toEqual(documentation(2));
  });

  it('has the same entry with no edit of the operation', async () => {
    const report = diffWire(await make('a', 'a'), await make('b', 'a'), true);
    expect(entries(report)).toEqual([ofDocument]);
    expect(report.summary).toEqual(documentation(1));
  });

  it('leaves the edit of the operation alone', async () => {
    const report = diffWire(await make('a', 'a'), await make('a', 'b'), true);
    expect(entries(report)).toEqual([ofOperation]);
    expect(report.summary).toEqual(documentation(1));
  });
});

describe('an annotation of a component that more than one site uses', () => {
  const at = '/components/schemas/Pet/description';
  const ofDocument = [undefined, 'description', at, at];

  it('has one entry for two operations that each have an edit', async () => {
    const make = (shared: string, own: string) =>
      api({
        paths: {
          '/pets': {
            get: { description: own, responses: { 200: reply(pet) } },
            post: { description: own, requestBody: body(pet), responses: { 201: reply(pet) } },
          },
        },
        components: { schemas: { Pet: described(shared) } },
      });
    const report = diffWire(await make('a', 'a'), await make('b', 'b'), true);
    expect(entries(report)).toEqual([
      ['GET /pets', 'description', `${G}/description`, `${G}/description`],
      ['POST /pets', 'description', `${P}/description`, `${P}/description`],
      ofDocument,
    ]);
    expect(report.summary).toEqual(documentation(3));
  });

  it('has one entry for each annotation keyword of the component', async () => {
    const make = (note: string) =>
      api({
        ...paths('get', { 'x-note': note, responses: { 200: reply(pet) } }),
        components: { schemas: { Pet: { type: 'object', title: note, 'x-note': note, example: { note } } } },
      });
    const report = diffWire(await make('a'), await make('b'), true);
    expect(entries(report)).toEqual([
      ['GET /pets', 'x-note', `${G}/x-note`, `${G}/x-note`],
      ...['title', 'x-note', 'example'].map((keyword) => [
        undefined,
        keyword,
        `/components/schemas/Pet/${keyword}`,
        `/components/schemas/Pet/${keyword}`,
      ]),
    ]);
  });

  it('has one entry when the new reference goes one hop less', async () => {
    const make = (shared: string, own: string, name: string) =>
      api({
        ...paths('get', { description: own, responses: { 200: reply({ $ref: `#/components/schemas/${name}` }) } }),
        components: { schemas: { Alias: pet, Pet: described(shared) } },
      });
    const before = await make('a', 'a', 'Alias');
    const after = await make('b', 'b', 'Pet');
    for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
      expect(entries(report)).toEqual([
        ['GET /pets', 'description', `${G}/description`, `${G}/description`],
        ofDocument,
      ]);
    }
  });

  it('keeps the compatibility entry of the component at the operation', async () => {
    const make = (type: string, note: string) =>
      api({
        ...paths('get', { description: note, responses: { 200: reply(pet) } }),
        components: { schemas: { Pet: described(note, { type }) } },
      });
    const report = diffWire(await make('string', 'a'), await make('integer', 'b'), true);
    expect(report.summary).toEqual({ breaking: 1, additive: 0, documentation: 2 });
    expect(entries(report)).toEqual([
      ['GET /pets', 'type', '/components/schemas/Pet/type', '/components/schemas/Pet/type'],
      ['GET /pets', 'description', `${G}/description`, `${G}/description`],
      ofDocument,
    ]);
  });
});

// The comparison of the two documents lists no `default`. A default that
// the API sends is thus an entry of each operation that sends it.
describe('a default that the API sends from a component', () => {
  const value = (note: string, own = 'a') => ({
    components: { schemas: { Pet: { type: 'string', default: note, description: note } } },
    description: own,
  });
  const at = '/components/schemas/Pet';
  const sender: [string, string, (note: string, own?: string) => Doc][] = [
    [
      'a response',
      'GET /pets',
      (note, own) => {
        const { components, description } = value(note, own);
        return { ...paths('get', { description, responses: { 200: reply(pet) } }), components };
      },
    ],
    [
      'a webhook payload',
      hook,
      (note, own) => {
        const { components, description } = value(note, own);
        return { ...webhooks({ description, requestBody: body(pet), responses: { 204: ok } }), components };
      },
    ],
  ];

  it.each(sender)('stays an entry of the operation beside a text of the component (%s)', async (_, operation, make) => {
    const before = await api(make('a'));
    const after = await api(make('b'));
    for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
      expect(entries(report)).toEqual([
        [operation, 'default', `${at}/default`, `${at}/default`],
        [undefined, 'description', `${at}/description`, `${at}/description`],
      ]);
      expect(report.summary).toEqual(documentation(2));
    }
  });

  it.each(sender)(
    'stays an entry of the operation beside an edit of the operation (%s)',
    async (_, operation, make) => {
      const report = diffWire(await api(make('a', 'a')), await api(make('b', 'b')), true);
      const own = operation === hook ? `${H}/description` : `${G}/description`;
      expect(entries(report)).toEqual([
        [operation, 'description', own, own],
        [operation, 'default', `${at}/default`, `${at}/default`],
        [undefined, 'description', `${at}/description`, `${at}/description`],
      ]);
    },
  );

  it('stays an entry of the operation behind a second component', async () => {
    const make = (note: string) =>
      api({
        ...paths('get', { description: note, responses: { 200: reply(pet) } }),
        components: {
          schemas: {
            Pet: { type: 'object', properties: { owner: { $ref: '#/components/schemas/Owner' } } },
            Owner: { type: 'string', default: note, description: note },
          },
        },
      });
    const owner = '/components/schemas/Owner';
    expect(entries(diffWire(await make('a'), await make('b'), true))).toEqual([
      ['GET /pets', 'description', `${G}/description`, `${G}/description`],
      ['GET /pets', 'default', `${owner}/default`, `${owner}/default`],
      [undefined, 'description', `${owner}/description`, `${owner}/description`],
    ]);
  });

  it('stays an entry of the operation for a component header', async () => {
    const make = (note: string) =>
      api({
        ...paths('get', { description: note, responses: { 200: { ...ok, headers: { 'X-Trace': trace } } } }),
        components: { headers: { Trace: { description: note, schema: { type: 'string', default: note } } } },
      });
    const shared = '/components/headers/Trace';
    expect(entries(diffWire(await make('a'), await make('b'), true))).toEqual([
      ['GET /pets', 'description', `${G}/description`, `${G}/description`],
      ['GET /pets', 'default', `${shared}/schema/default`, `${shared}/schema/default`],
      [undefined, 'description', `${shared}/description`, `${shared}/description`],
    ]);
  });
});

// Each of these edits has a pointer that no entry of the document has.
// It is thus an edit of the operation.
describe('an annotation that is not at one component in the two documents', () => {
  const own = ['GET /pets', 'description', `${G}/description`, `${G}/description`];
  const schema = `${G}/responses/200/content/application~1json/schema`;

  it('keeps the entry of a reference that names a different component', async () => {
    const make = (name: string, text: string) =>
      api({
        ...paths('get', { description: text, responses: { 200: reply({ $ref: `#/components/schemas/${name}` }) } }),
        components: { schemas: { Cat: described('A cat.'), Dog: described('A dog.') } },
      });
    const before = await make('Cat', 'a');
    const after = await make('Dog', 'b');
    const [cat, dog] = ['/components/schemas/Cat/description', '/components/schemas/Dog/description'];
    expect(entries(diffWire(before, after, true))).toEqual([own, ['GET /pets', 'description', cat, dog]]);
    expect(entries(diffWire(after, before, true))).toEqual([own, ['GET /pets', 'description', dog, cat]]);
  });

  // The operation and the component `Pet` make the same move. The walk
  // of the operation reaches the two texts two times. The report lists
  // the difference one time.
  it.each([
    ['before', ['pet', 'part']],
    ['after', ['part', 'pet']],
  ])('lists that text one time when the walk reads a shared component %s the reference', async (_, order) => {
    const make = (name: string, text: string) => {
      const part = { $ref: `#/components/schemas/${name}` };
      const schemas = {
        Cat: described('A cat.'),
        Dog: described('A dog.'),
        Pet: { type: 'object', properties: { part } },
      };
      const properties = Object.fromEntries(order.map((key) => [key, key === 'pet' ? pet : part]));
      return api({
        ...paths('get', { description: text, responses: { 200: reply({ type: 'object', properties }) } }),
        components: { schemas },
      });
    };
    const [cat, dog] = ['/components/schemas/Cat/description', '/components/schemas/Dog/description'];
    for (const [from, to] of [
      ['Cat', 'Dog'],
      ['Dog', 'Cat'],
    ]) {
      const report = diffWire(await make(from, 'a'), await make(to, 'b'), true);
      const [old, next] = from === 'Cat' ? [cat, dog] : [dog, cat];
      const stated = entries(report).filter(
        ([, , oldPointer, newPointer]) => oldPointer === old && newPointer === next,
      );
      expect(stated.map(([, keyword]) => keyword)).toEqual(['description']);
    }
  });

  it('keeps the two pointers of a schema that moves to a component', async () => {
    const make = (moved: boolean, text: string) =>
      api({
        ...paths('get', { description: text, responses: { 200: reply(moved ? pet : described('a')) } }),
        components: { schemas: { Pet: described(text) } },
      });
    const before = await make(false, 'a');
    const after = await make(true, 'b');
    const component = '/components/schemas/Pet/description';
    expect(entries(diffWire(before, after, true))).toEqual([
      own,
      ['GET /pets', 'description', `${schema}/description`, component],
      [undefined, 'description', component, component],
    ]);
    expect(entries(diffWire(after, before, true))).toEqual([
      own,
      ['GET /pets', 'description', component, `${schema}/description`],
      [undefined, 'description', component, component],
    ]);
  });

  it('keeps the two pointers of a header that moves to a component', async () => {
    const make = (entry: Doc, components: Doc = {}) =>
      api({ ...paths('get', { responses: { 200: { ...ok, headers: { 'X-Trace': entry } } } }), components });
    const before = await make(header('a'));
    const after = await make(trace, { headers: { Trace: header('b') } });
    const inline = `${G}/responses/200/headers/X-Trace/description`;
    const component = '/components/headers/Trace/description';
    expect(entries(diffWire(before, after, true))).toEqual([['GET /pets', 'description', inline, component]]);
    expect(entries(diffWire(after, before, true))).toEqual([['GET /pets', 'description', component, inline]]);
  });
});

// The comparison of the two documents does not find each edit of a
// component. An operation keeps an edit that the document does not list:
// the report must not lose an edit. Each test reads one edit by its
// pointers, and the edit has one entry.
describe('an edit of a component that the document does not list', () => {
  const own = ['GET /pets', 'description', `${G}/description`, `${G}/description`];
  const listed = (report: ReturnType<typeof diffWire>, oldPointer?: string, newPointer?: string) =>
    entries(report).filter(([, , from, to]) => from === oldPointer && to === newPointer);
  const get = (description: string, response: Doc, components: Doc) =>
    api({ ...paths('get', { description, responses: { 200: response } }), components });

  it('lists a text of a header with a new case of its name one time', async () => {
    const make = (name: string, note: string) =>
      get(
        note,
        { $ref: '#/components/responses/Pets' },
        { responses: { Pets: { ...ok, headers: { [name]: header(note) } } } },
      );
    const report = diffWire(await make('X-Trace', 'a'), await make('x-trace', 'b'), true);
    const at = '/components/responses/Pets/headers';
    expect(entries(report)).toContainEqual(own);
    expect(listed(report, `${at}/X-Trace/description`, `${at}/x-trace/description`)).toHaveLength(1);
  });

  it('lists a text of a new schema with no rule one time', async () => {
    const make = (note: string, rest: Doc) => get(note, reply(pet), { schemas: { Pet: { type: 'object', ...rest } } });
    const after = await make('b', { additionalProperties: { description: 'Any value.' } });
    const report = diffWire(await make('a', {}), after, true);
    expect(entries(report)).toContainEqual(own);
    expect(listed(report, undefined, '/components/schemas/Pet/additionalProperties/description')).toHaveLength(1);
  });

  it('lists a text inside a schema that moves to a reference one time', async () => {
    const owner = (note: string) => ({ type: 'object', properties: { id: described(note, text) } });
    const make = (note: string, moved: boolean) => {
      const Pet = {
        type: 'object',
        properties: { owner: moved ? { $ref: '#/components/schemas/Owner' } : owner('a') },
      };
      return get(note, reply(pet), { schemas: { Pet, Owner: owner('b') } });
    };
    const report = diffWire(await make('a', false), await make('b', true), true);
    const inline = '/components/schemas/Pet/properties/owner/properties/id/description';
    expect(entries(report)).toContainEqual(own);
    expect(listed(report, inline, '/components/schemas/Owner/properties/id/description')).toHaveLength(1);
  });

  // The path item has its own verdict for its `summary`, and its own
  // entry. The operation has no edit of its own, so it has no entry: the
  // text of the component is an entry of the document only.
  it('gives the text of a path item to the path item, and no entry to its operation', async () => {
    const make = (note: string) =>
      api({
        paths: { '/pets': { summary: note, get: { responses: { 200: reply(pet) } } } },
        components: { schemas: { Pet: described(note) } },
      });
    const report = diffWire(await make('a'), await make('b'), true);
    const at = '/components/schemas/Pet/description';
    const item = '/paths/~1pets/summary';
    expect(report.summary).toEqual(documentation(2));
    expect(listed(report, at, at)).toEqual([[undefined, 'description', at, at]]);
    expect(listed(report, item, item)).toEqual([[undefined, 'summary', item, item]]);
    expect(entries(report).filter(([operation]) => operation === 'GET /pets')).toHaveLength(0);
  });
});
