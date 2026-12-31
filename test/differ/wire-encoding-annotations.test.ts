import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Doc = Record<string, unknown>;
type Site = 'request' | 'webhook' | 'callback' | 'response';

const ok = { description: 'OK' };
const text = { type: 'string' };
const form = 'multipart/form-data';
const roots: Record<Site, string> = {
  request: '/paths/~1pets~1{petId}~1photo/put/requestBody',
  webhook: '/webhooks/photoUploaded/post/requestBody',
  callback: '/paths/~1pets~1{petId}~1photo/put/callbacks/onUpload/{$request.query.url}/post/requestBody',
  response: '/paths/~1pets~1{petId}~1photo/put/responses/200',
};
const operations: Record<Site, string> = {
  request: 'PUT /pets/{petId}/photo',
  webhook: 'webhook photoUploaded POST',
  callback: 'PUT /pets/{petId}/photo callback onUpload POST {$request.query.url}',
  response: 'PUT /pets/{petId}/photo',
};
const escaped = (key: string) => key.replace('/', '~1');

/** Declare a form body. Its `encoding` gives headers to one part. */
function parts(headers: Doc, part: Doc = {}, media = form, name = 'photo') {
  const schema = { type: 'object', properties: { [name]: { type: 'string', format: 'binary' } } };
  return { [media]: { schema, encoding: { [name]: { contentType: 'image/png', headers, ...part } } } };
}

/** Put one `content` map at a site. With `shared`, declare the body as a component. */
async function api(site: Site, content: Doc, openapi = '3.1.0', components: Doc = {}, shared = false) {
  const declared = { required: true, content };
  const body = shared ? { $ref: '#/components/requestBodies/Photo' } : declared;
  const receiver = { post: { requestBody: body, responses: { 204: ok } } };
  const put = {
    operationId: 'uploadPhoto',
    parameters: [{ name: 'petId', in: 'path', required: true, schema: text }],
    ...(site === 'request' && { requestBody: body }),
    ...(site === 'callback' && { callbacks: { onUpload: { '{$request.query.url}': receiver } } }),
    responses: site === 'response' ? { 200: { ...ok, content } } : { 204: ok },
  };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: site === 'webhook' ? {} : { '/pets/{petId}/photo': { put } },
    ...(site === 'webhook' && { webhooks: { photoUploaded: receiver } }),
    components: { ...components, ...(shared && { requestBodies: { Photo: declared } }) },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

const header = { description: 'Trace id.', schema: text };
const trace = (site: Site, media = form) => `${roots[site]}/content/${escaped(media)}/encoding/photo/headers/X-Trace`;
const documentation = (keyword: string, oldPointer?: string, newPointer?: string, site?: Site) => ({
  kind: 'documentation-changed',
  ...(site && { operation: operations[site] }),
  classification: 'documentation',
  keyword,
  ...(oldPointer && { oldPointer }),
  ...(newPointer && { newPointer }),
});
const located = (changes: ReturnType<typeof diffWire>['changes']) =>
  changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);
const one = { breaking: 0, additive: 0, documentation: 1 };

const sites: [Site, string][] = [
  ['request', '3.1.0'],
  ['request', '3.0.3'],
  ['webhook', '3.1.0'],
  ['callback', '3.1.0'],
  ['callback', '3.0.3'],
  ['response', '3.1.0'],
  ['response', '3.0.3'],
];
const described = (description: string) => ({ schema: { ...text, description } });
const inContent = (description: string) => ({ content: { 'application/json': described(description) } });
// The keyword, its place below the header, and the header on each side.
const edits: [string, string, Doc, Doc][] = [
  ['description', 'description', header, { ...header, description: 'The trace id.' }],
  ['example', 'example', { ...header, example: 'a' }, { ...header, example: 'b' }],
  ['examples', 'examples', { ...header, examples: { one: { value: 'a' } } }, { ...header, examples: {} }],
  ['x-note', 'x-note', { ...header, 'x-note': 'a' }, { ...header, 'x-note': 'b' }],
  ['description', 'schema/description', described('a'), described('b')],
  ['description', 'content/application~1json/schema/description', inContent('a'), inContent('b')],
];

describe.each(sites)('an annotation on a header of an encoding entry (%s, %s)', (site, openapi) => {
  it.each(edits)('reports an edit of %s at %s (#1072)', async (keyword, place, old, next) => {
    const before = await api(site, parts({ 'X-Trace': old }), openapi);
    const after = await api(site, parts({ 'X-Trace': next }), openapi);
    const at = `${trace(site)}/${place}`;
    const entry = documentation(keyword, at, at, site);
    for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
      expect(report.summary).toEqual(one);
      expect(report.changes).toEqual([entry]);
    }
    const { kind, operation, classification } = entry;
    expect(diffWire(before, after).changes).toEqual([{ kind, operation, classification }]);
    expect(diffWire(before, before, true).changes).toEqual([]);
  });

  it('reports `deprecated: true` and a new description on the side that declares them', async () => {
    const before = await api(site, parts({ 'X-Trace': { schema: text } }), openapi);
    for (const [keyword, value] of Object.entries({ deprecated: true, description: 'Trace id.' })) {
      const after = await api(site, parts({ 'X-Trace': { schema: text, [keyword]: value } }), openapi);
      const at = `${trace(site)}/${keyword}`;
      expect(diffWire(before, after, true).summary).toEqual(one);
      expect(diffWire(before, after, true).changes).toEqual([documentation(keyword, undefined, at, site)]);
      expect(diffWire(after, before, true).changes).toEqual([documentation(keyword, at, undefined, site)]);
    }
  });

  it('reports an extension of the encoding entry', async () => {
    const before = await api(site, parts({ 'X-Trace': header }, { 'x-note': 'a' }), openapi);
    const after = await api(site, parts({ 'X-Trace': header }, { 'x-note': 'b' }), openapi);
    const at = `${roots[site]}/content/${escaped(form)}/encoding/photo/x-note`;
    expect(diffWire(before, after, true).changes).toEqual([documentation('x-note', at, at, site)]);
  });
});

describe.each([
  ['request', '3.1.0'],
  ['request', '3.0.3'],
  ['webhook', '3.1.0'],
  ['callback', '3.0.3'],
] as [Site, string][])('a compatibility edit on a header of an encoding entry (%s, %s)', (site, openapi) => {
  const type = `${trace(site)}/schema/type`;

  it('stays one breaking entry and adds no documentation entry', async () => {
    const before = await api(site, parts({ 'X-Trace': header }), openapi);
    const after = await api(site, parts({ 'X-Trace': { ...header, schema: { type: 'integer' } } }), openapi);
    for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
      expect(report.summary).toEqual({ breaking: 1, additive: 0, documentation: 0 });
      expect(report.changes).toMatchObject([{ kind: 'request-body-changed', operation: operations[site] }]);
      expect(located(report.changes)).toEqual([['breaking', 'type', type, type]]);
    }
  });

  it('keeps the two entries apart when a description changes beside the type', async () => {
    const before = await api(site, parts({ 'X-Trace': header }), openapi);
    const after = await api(site, parts({ 'X-Trace': { description: 'Id.', schema: { type: 'integer' } } }), openapi);
    const report = diffWire(before, after, true);
    const description = `${trace(site)}/description`;
    expect(report.summary).toEqual({ breaking: 1, additive: 0, documentation: 1 });
    expect(located(report.changes)).toEqual([
      ['breaking', 'type', type, type],
      ['documentation', 'description', description, description],
    ]);
  });
});

describe('a default of an encoding header', () => {
  const withDefault = (value: string, name = 'X-Trace') => parts({ [name]: { schema: { ...text, default: value } } });

  it('stays a break where the client writes the header', async () => {
    const report = diffWire(await api('request', withDefault('a')), await api('request', withDefault('b')), true);
    const at = `${trace('request')}/schema/default`;
    expect(report.summary).toEqual({ breaking: 1, additive: 0, documentation: 0 });
    expect(located(report.changes)).toEqual([['breaking', 'default', at, at]]);
  });

  it.each(['webhook', 'callback', 'response'] as Site[])(
    'is documentation in a %s that the API sends',
    async (site) => {
      const before = await api(site, withDefault('a'));
      const after = await api(site, withDefault('b'));
      const at = `${trace(site)}/schema/default`;
      for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
        expect(report.summary).toEqual(one);
        expect(report.changes).toEqual([documentation('default', at, at, site)]);
      }
      // A header name has no case there, as for a response header.
      const lower = await api(site, withDefault('b', 'x-trace'));
      expect(diffWire(before, lower, true).changes).toEqual([
        documentation('default', at, at.replace('X-Trace', 'x-trace'), site),
      ]);
    },
  );
});

describe('references below an encoding entry', () => {
  const reference = { $ref: '#/components/headers/Trace' };
  const shared = (description: string) => ({ headers: { Trace: { ...header, description } } });
  const component = '/components/headers/Trace/description';

  it.each(['3.1.0', '3.0.3'])('reports an edit of a shared header one time for the document (%s)', async (openapi) => {
    const before = await api('request', parts({ 'X-Trace': reference }), openapi, shared('a'));
    const after = await api('request', parts({ 'X-Trace': reference }), openapi, shared('b'));
    expect(diffWire(before, after, true).summary).toEqual(one);
    expect(diffWire(before, after, true).changes).toEqual([documentation('description', component, component)]);
  });

  it.each(['3.1.0', '3.0.3'])('points at each declaration when a header moves to a component (%s)', async (openapi) => {
    const before = await api('request', parts({ 'X-Trace': header }), openapi);
    const after = await api('request', parts({ 'X-Trace': reference }), openapi, shared('The trace id.'));
    const inline = `${trace('request')}/description`;
    expect(diffWire(before, after, true).changes).toEqual([documentation('description', inline, component, 'request')]);
    expect(diffWire(after, before, true).changes).toEqual([documentation('description', component, inline, 'request')]);
  });

  it.each(['request', 'webhook'] as Site[])('reports an edit in a shared %s body one time', async (site) => {
    const before = await api(site, parts({ 'X-Trace': header }), '3.1.0', {}, true);
    const after = await api(site, parts({ 'X-Trace': { ...header, description: 'Id.' } }), '3.1.0', {}, true);
    const at = `/components/requestBodies/Photo/content/${escaped(form)}/encoding/photo/headers/X-Trace/description`;
    expect(diffWire(before, after, true).summary).toEqual(one);
    expect(diffWire(before, after, true).changes).toEqual([documentation('description', at, at)]);
  });
});

describe.each(sites)('an encoding entry that one document does not declare (%s, %s)', (site, openapi) => {
  const binary = { type: 'string', format: 'binary' };
  const media = (encoding?: Doc) => ({
    [form]: { schema: { type: 'object', properties: { photo: binary, name: text } }, ...(encoding && { encoding }) },
  });
  const note = `${roots[site]}/content/${escaped(form)}/encoding/photo/x-note`;

  // A part with no entry has the default entry. The new entry changes no
  // wire setting, so its extension is the only edit.
  it.each([
    ['no `encoding`', undefined],
    ['an empty `encoding`', {}],
    ['an entry for a different part', { name: {} }],
  ])('reports an extension of a new entry beside %s', async (_, encoding) => {
    const before = await api(site, media(encoding), openapi);
    const after = await api(site, media({ ...encoding, photo: { 'x-note': 'a' } }), openapi);
    expect(diffWire(before, after, true).summary).toEqual(one);
    expect(diffWire(before, after, true).changes).toEqual([documentation('x-note', undefined, note, site)]);
    expect(diffWire(after, before, true).changes).toEqual([documentation('x-note', note, undefined, site)]);
    const { kind, operation, classification } = documentation('x-note', undefined, undefined, site);
    expect(diffWire(before, after).changes).toEqual([{ kind, operation, classification }]);
  });

  it('reports no edit for a new entry with no annotation', async () => {
    const before = await api(site, media(), openapi);
    const after = await api(site, media({ photo: {} }), openapi);
    expect(diffWire(before, after, true).changes).toEqual([]);
    expect(diffWire(after, before, true).changes).toEqual([]);
  });

  // The schema comparison reports a new part. The entry of that part in
  // `encoding` belongs to the addition, as the text of a new property does.
  const captioned = (schema: Doc, encoding?: Doc) => ({ [form]: { schema, ...(encoding && { encoding }) } });
  const fields = (properties: Doc) => ({ type: 'object', properties });
  const caption = { caption: { 'x-note': 'Shown below the photo.' } };
  const content = `${roots[site]}/content/${escaped(form)}`;

  it.each([
    ['an inline schema', fields({ photo: binary }), fields({ photo: binary, caption: text }), 'properties'],
    [
      'an `allOf` member',
      { allOf: [fields({ photo: binary })] },
      { allOf: [fields({ photo: binary }), fields({ caption: text })] },
      'allOf',
    ],
  ])('gives no documentation entry for the entry of a new part in %s', async (_, old, next, keyword) => {
    const before = await api(site, captioned(old, { photo: {} }), openapi);
    const after = await api(site, captioned(next, { photo: {}, ...caption }), openapi);
    for (const report of [diffWire(before, after, true), diffWire(after, before, true)]) {
      expect(report.summary.documentation).toBe(0);
      expect(report.changes.map((change) => change.keyword)).toEqual([keyword]);
    }
    expect(diffWire(before, after).changes.map((change) => change.kind)).not.toContain('documentation-changed');
  });

  it('gives no documentation entry for the entry of a new part in a component schema', async () => {
    const reference = { $ref: '#/components/schemas/Form' };
    const before = await api(site, captioned(reference), openapi, { schemas: { Form: fields({ photo: binary }) } });
    const after = await api(site, captioned(reference, caption), openapi, {
      schemas: { Form: fields({ photo: binary, caption: text }) },
    });
    const part = '/components/schemas/Form/properties/caption';
    expect(located(diffWire(before, after, true).changes).map(([, ...rest]) => rest)).toEqual([
      ['properties', undefined, part],
    ]);
    expect(located(diffWire(after, before, true).changes).map(([, ...rest]) => rest)).toEqual([
      ['properties', part, undefined],
    ]);
  });

  it('pairs the entry with the default entry when the part is not new', async () => {
    const at = `${content}/encoding/caption/x-note`;
    const entry = [documentation('x-note', undefined, at, site)];
    // The two documents declare the part.
    const declared = fields({ photo: binary, caption: text });
    expect(
      diffWire(
        await api(site, captioned(declared), openapi),
        await api(site, captioned(declared, caption), openapi),
        true,
      ).changes,
    ).toEqual(entry);
    // No document declares the part.
    const absent = fields({ photo: binary });
    expect(
      diffWire(await api(site, captioned(absent), openapi), await api(site, captioned(absent, caption), openapi), true)
        .changes,
    ).toEqual(entry);
  });

  it('reports an edit of the entry of a new part when the two documents have the entry', async () => {
    const at = `${content}/encoding/caption/x-note`;
    const before = await api(site, captioned(fields({ photo: binary }), { caption: { 'x-note': 'a' } }), openapi);
    const after = await api(
      site,
      captioned(fields({ photo: binary, caption: text }), { caption: { 'x-note': 'b' } }),
      openapi,
    );
    const report = diffWire(before, after, true);
    expect(report.summary.documentation).toBe(1);
    expect(report.changes).toContainEqual(documentation('x-note', at, at, site));
  });
});

describe('a new encoding entry with a wire setting', () => {
  const media = (encoding?: Doc) => ({
    [form]: {
      schema: { type: 'object', properties: { photo: { type: 'string', format: 'binary' } } },
      ...(encoding && { encoding }),
    },
  });
  const entry = `${roots.request}/content/${escaped(form)}/encoding/photo`;

  it('keeps the annotation of a new header in the entry for the new header', async () => {
    const before = await api('request', media());
    const after = await api('request', media({ photo: { headers: { 'X-Trace': header } } }));
    expect(located(diffWire(before, after, true).changes)).toEqual([['additive', 'encoding', undefined, entry]]);
    expect(located(diffWire(after, before, true).changes)).toEqual([['breaking', 'encoding', entry, undefined]]);
  });

  it('reports an extension of the entry beside the wire change', async () => {
    const before = await api('request', media());
    const after = await api('request', media({ photo: { contentType: 'image/png', 'x-note': 'a' } }));
    const report = diffWire(before, after, true);
    expect(report.summary).toEqual({ breaking: 1, additive: 0, documentation: 1 });
    expect(located(report.changes)).toEqual([
      ['breaking', 'encoding', undefined, entry],
      ['documentation', 'x-note', undefined, `${entry}/x-note`],
    ]);
  });
});

describe('names below an encoding entry', () => {
  it('reads a part and a header as names, not as annotations', async () => {
    const named = (contentType: string, description: string, type = 'string') => ({
      [form]: {
        schema: { type: 'object', properties: { description: text } },
        encoding: { description: { contentType, headers: { 'x-note': { description, schema: { type } } } } },
      },
    });
    const before = await api('request', named('text/plain', 'a'));
    const part = `${roots.request}/content/${escaped(form)}/encoding/description`;
    const note = `${part}/headers/x-note`;
    // A new value of the part is a change of the part, not of a text.
    const retyped = diffWire(before, await api('request', named('text/csv', 'a')), true);
    expect(retyped.summary).toEqual({ breaking: 1, additive: 0, documentation: 0 });
    expect(located(retyped.changes)).toEqual([
      ['breaking', 'contentType', `${part}/contentType`, `${part}/contentType`],
    ]);
    const narrowed = diffWire(before, await api('request', named('text/plain', 'a', 'integer')), true);
    expect(located(narrowed.changes)).toEqual([['breaking', 'type', `${note}/schema/type`, `${note}/schema/type`]]);
    // The text of the header with the name "x-note" is an annotation.
    const edited = diffWire(before, await api('request', named('text/plain', 'b')), true);
    expect(edited.summary).toEqual(one);
    expect(located(edited.changes)).toEqual([
      ['documentation', 'description', `${note}/description`, `${note}/description`],
    ]);
  });

  it('pairs the header across a new spelling of the media type key', async () => {
    const respelled = 'Multipart/Form-Data';
    const before = await api('request', parts({ 'X-Trace': header }));
    const after = await api('request', parts({ 'X-Trace': { ...header, description: 'Id.' } }, {}, respelled));
    const at = (media: string) => `${trace('request', media)}/description`;
    expect(diffWire(before, after, true).changes).toEqual([
      documentation('description', at(form), at(respelled), 'request'),
    ]);
    expect(diffWire(after, before, true).changes).toEqual([
      documentation('description', at(respelled), at(form), 'request'),
    ]);
  });

  it.each(['application/x-www-form-urlencoded', 'application/json'])('reads the encoding of %s', async (media) => {
    const before = await api('request', parts({ 'X-Trace': header }, {}, media));
    const after = await api('request', parts({ 'X-Trace': { ...header, description: 'Id.' } }, {}, media));
    const at = `${trace('request', media)}/description`;
    expect(diffWire(before, after, true).changes).toEqual([documentation('description', at, at, 'request')]);
  });
});
