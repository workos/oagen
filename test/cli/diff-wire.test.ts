import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

type Doc = Record<string, unknown>;
const text = { type: 'string' };
const integer = { type: 'integer' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const model = (properties: Doc) => ({ type: 'object', properties, required: Object.keys(properties) });
const content = (schema: unknown, type = 'application/json') => ({ [type]: { schema } });
const response = (schema: unknown) => ({ description: 'OK', content: content(schema) });
const ok = { 200: response(text) };
const endpoint = (op: Doc, extra: Doc = {}) => ({
  paths: { '/pets': { post: { operationId: 'createPet', responses: ok, ...op } } },
  ...extra,
});
const read = (schema: unknown, schemas: Doc = {}) =>
  endpoint({ responses: { 201: response(schema) } }, { components: { schemas } });
const write = (schema: unknown, type?: string) => endpoint({ requestBody: { content: content(schema, type) } });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-938-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function diff(
  old: Doc,
  next: Doc,
  code: number,
  options: Partial<Parameters<typeof diffCommand>[0]> = {},
  openapi = '3.1.0',
) {
  function file(name: string, contents: Doc) {
    const path = join(dir, name + '.json');
    writeFileSync(path, JSON.stringify({ openapi, info: { title: 'Pets', version: '1' }, ...contents }));
    return path;
  }
  const log = vi.mocked(console.log);
  log.mockClear();
  await expect(
    diffCommand({ old: file('old', old), new: file('new', next), wire: true, ...options }),
  ).rejects.toMatchObject({ exitCode: code });
  if (code === 3) return expect(log).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledOnce();
  return JSON.parse(log.mock.calls[0][0]);
}

describe.each(['3.0.3', '3.1.0'])('oagen diff --wire (%s)', (openapi) => {
  const compare = (a: Doc, b: Doc, code: number) => diff(a, b, code, {}, openapi);

  it('compares shapes through model renames, inlining and shared error components', async () => {
    const pet = model({ id: text, name: text });
    const original = read(ref('Pet'), { Pet: pet });
    expect((await compare(original, read(pet), 0)).changes).toEqual([]);
    await compare(original, read(ref('Animal'), { Animal: pet }), 0);
    await compare(original, read(ref('Animal'), { Animal: model({ id: text }) }), 2);
    const error = model({ message: text });
    const withError = (schema: Doc) =>
      endpoint(
        { responses: { ...ok, 400: response(schema), 404: response(ref('Error')) } },
        { components: { schemas: { Error: error } } },
      );
    await compare(withError(error), withError(ref('Error')), 0);
  });

  it('keeps SDK renames breaking by default', async () => {
    const pet = model({ id: text });
    const sdk = await diff(
      read(ref('Pet'), { Pet: pet }),
      read(ref('Animal'), { Animal: pet }),
      2,
      { wire: false },
      openapi,
    );
    expect(sdk.changes).toContainEqual(expect.objectContaining({ kind: 'model-renamed' }));
    expect(sdk.summary).not.toHaveProperty('documentation');
  });

  it('matches request parameters by position, location and serialization', async () => {
    const pathParam = (name: string, schema: Doc) => ({ name, in: 'path', required: true, schema });
    const get = (owner: string, pet: string, tag: Doc, schema = text) => ({
      paths: {
        [`/owners/{${owner}}/pets/{${pet}}`]: {
          parameters: [pathParam(owner, integer), pathParam(pet, integer)],
          get: { parameters: [{ name: 'tag', in: 'query', schema: tag }, pathParam(pet, schema)], responses: ok },
        },
      },
    });
    const old = get('ownerId', 'petId', { type: 'boolean' });
    const words = { type: 'string', enum: ['true', 'false'] };
    await compare(old, get('owner', 'pet', words), 0);
    const report = await compare(old, get('owner', 'pet', words, integer), 2);
    expect(report.changes).toEqual([
      {
        kind: 'parameter-changed',
        operation: 'GET /owners/{owner}/pets/{pet}',
        parameter: 'path:#2',
        keyword: 'type',
        approval: null,
        oldPointer: '/paths/~1owners~1{ownerId}~1pets~1{petId}/get/parameters/1/schema/type',
        newPointer: '/paths/~1owners~1{owner}~1pets~1{pet}/get/parameters/1/schema/type',
        classification: 'breaking',
      },
    ]);
  });

  it('compares the items and properties of a parameter by their HTTP spelling (#1064)', async () => {
    const flag = { type: 'boolean' };
    const words = { type: 'string', enum: ['false', 'true'] };
    const filter = (schema: Doc, rest: Doc = {}) =>
      endpoint({ parameters: [{ name: 'filter', in: 'query', schema, ...rest }] });
    const items = (value: Doc) => ({ type: 'array', items: value });
    const tame = (value: Doc) => ({ type: 'object', properties: { tame: value } });
    const deep = { style: 'deepObject', explode: true };
    for (const [old, next] of [
      [filter(items(flag)), filter(items(words))],
      [filter(tame(flag)), filter(tame(words))],
      [filter(tame(flag), deep), filter(tame(words), deep)],
      [filter(items(flag), { in: 'header' }), filter(items(words), { in: 'header' })],
      [filter(items(flag), { in: 'cookie' }), filter(items(words), { in: 'cookie' })],
      [filter(flag), filter(words)],
    ]) {
      expect((await compare(old, next, 0)).changes).toEqual([]);
      expect((await compare(next, old, 0)).changes).toEqual([]);
    }
    // A real edit of the items stays a break.
    const report = await compare(filter(items(flag)), filter(items(integer)), 2);
    expect(report.changes).toMatchObject([
      {
        kind: 'parameter-changed',
        parameter: 'query:filter',
        keyword: 'type',
        classification: 'breaking',
        oldPointer: '/paths/~1pets/post/parameters/0/schema/items/type',
        newPointer: '/paths/~1pets/post/parameters/0/schema/items/type',
      },
    ]);
    // OpenAPI defines no text for an item of an item.
    await compare(filter(items(items(flag))), filter(items(items(words))), 2);
    // A parameter with content and a request body keep their JSON types.
    const json = (schema: Doc) => endpoint({ parameters: [{ name: 'filter', in: 'query', content: content(schema) }] });
    await compare(json(items(flag)), json(items(words)), 2);
    await compare(write(tame(flag)), write(tame(words)), 2);
    const form = 'application/x-www-form-urlencoded';
    await compare(write(tame(flag), form), write(tame(words), form), 2);
  });

  it('pairs by method and path across tag changes and dropped or renamed operation ids', async () => {
    await compare(endpoint({}), endpoint({ operationId: 'savePet' }), 0);
    await compare(endpoint({}), endpoint({ operationId: undefined }), 0);
    await compare(endpoint({ tags: ['pets'] }), endpoint({ tags: ['animals'] }), 0);
    await compare(endpoint({}), { paths: { '/pets': { put: { responses: ok } } } }, 2);
    await compare(endpoint({}), { paths: { '/animals': { post: { responses: ok } } } }, 2);
  });

  it('distinguishes declared response values from equivalent spellings', async () => {
    const kind = { ...text, enum: ['cat', 'dog'] };
    const pet = (type: Doc) => read(model({ kind: type }), { Kind: kind });
    await compare(pet(ref('Kind')), pet({ anyOf: [ref('Kind'), text] }), 0);
    await compare(pet({ ...text, const: 'cat' }), pet({ ...text, enum: ['cat'] }), 0);
    await compare(pet(kind), pet({ ...text, enum: [...kind.enum, 'fish'] }), 2);
    const labels = (schema: Doc) => read(model({ labels: schema }));
    await compare(
      labels({ type: 'object' }),
      labels({ type: 'object', patternProperties: { '^x-': text }, additionalProperties: false }),
      1,
    );
  });

  it('reports narrower inputs and wider outputs as breaking', async () => {
    const name = (format?: string) => write(model({ name: { ...text, format } }));
    await compare(name(), name('email'), 2);
    await compare(name('date-time'), name('date'), 2);
    await compare(write(model({ name: text })), write({ ...model({ name: text }), additionalProperties: false }), 2);
    const id = (limits: Doc) => read(model({ id: { ...text, ...limits } }));
    await compare(id({ maxLength: 3 }), id({ maxLength: 10 }), 2);
    await compare(id({ format: 'date' }), id({ format: 'date-time' }), 2);
    await compare(id({ format: 'date' }), id({}), 2);
    const union = (...values: string[]) => ({
      oneOf: values.map((value) => model({ kind: { ...text, enum: [value] } })),
    });
    const pets = union('cat', 'dog');
    const more = union('cat', 'dog', 'fish');
    await compare(read(pets), read(more), 2);
    await compare(write(pets), write(more), 1);
    await compare(write(text), write(text, '*/*'), 1);
  });

  it('reports a newly declared redirect even without a response body', async () => {
    const redirect = { description: 'See other', headers: { Location: { required: true, schema: text } } };
    const report = await compare(endpoint({}), endpoint({ responses: { ...ok, 303: redirect } }), 2);
    expect(report.changes).toEqual([
      {
        kind: 'response-added',
        operation: 'POST /pets',
        status: '303',
        approval: null,
        keyword: 'responses',
        newPointer: '/paths/~1pets/post/responses/303',
        classification: 'breaking',
      },
    ]);
  });
});

describe('wire report and CLI integration', () => {
  it('treats a withdrawn 403 as compatible on the wire while preserving the SDK break', async () => {
    const withError = endpoint({ responses: { ...ok, 403: response(model({ message: text })) } });
    const withoutError = endpoint({});
    const sdk = await diff(withError, withoutError, 2, { wire: false });
    expect(sdk.changes).toContainEqual(
      expect.objectContaining({ kind: 'operation-modified', classification: 'breaking', errorsChanged: true }),
    );

    const removed = await diff(withError, withoutError, 1);
    expect(removed.changes).toEqual([
      {
        kind: 'response-removed',
        operation: 'POST /pets',
        status: '403',
        approval: null,
        keyword: 'responses',
        oldPointer: '/paths/~1pets/post/responses/403',
        classification: 'additive',
      },
    ]);
    // A client reads a status that it does not recognize as the x00 of its class (#968).
    const added = await diff(withoutError, withError, 1);
    expect(added.changes).toEqual([
      {
        kind: 'response-added',
        operation: 'POST /pets',
        status: '403',
        approval: null,
        keyword: 'responses',
        newPointer: '/paths/~1pets/post/responses/403',
        classification: 'additive',
      },
    ]);
  });

  it('counts documentation separately with and without a wire change', async () => {
    for (const docs of [{ summary: 'New' }, { description: 'New' }, { tags: ['Pets'] }, { 'x-note': true }]) {
      const report = await diff(endpoint({}), endpoint(docs), 0);
      expect(report.summary).toEqual({
        additive: 0,
        breaking: 0,
        documentation: 1,
        approvedBreaking: 0,
        unapprovedBreaking: 0,
      });
      expect(report.changes[0].classification).toBe('documentation');
    }
    const report = await diff(
      endpoint({}),
      endpoint({ summary: 'New', parameters: [{ in: 'query', name: 'q', schema: text }] }),
      1,
    );
    expect(report.summary).toEqual({
      additive: 1,
      breaking: 0,
      documentation: 1,
      approvedBreaking: 0,
      unapprovedBreaking: 0,
    });
  });

  it('reads nested descriptions as documentation and preserves property names that look like annotations', async () => {
    const pet = (description: Doc) => read(model({ description }));
    const docs = await diff(pet(text), pet({ ...text, description: 'A pet' }), 0);
    expect(docs.summary).toEqual({
      additive: 0,
      breaking: 0,
      documentation: 1,
      approvedBreaking: 0,
      unapprovedBreaking: 0,
    });
    const data = await diff(pet(text), pet(integer), 2);
    expect(data.summary).toEqual({
      additive: 0,
      breaking: 1,
      documentation: 0,
      approvedBreaking: 0,
      unapprovedBreaking: 1,
    });
  });

  it('checks an explicit status against its previous range and follows a referenced response header', async () => {
    const withCode = (headers: Doc, required: boolean) =>
      endpoint(
        { responses: { '2XX': response(text), 201: { ...response(text), headers } } },
        { components: { headers: { key: { required, schema: text } } } },
      );
    const header = { $ref: '#/components/headers/key' };
    const before = withCode({ 'X-ID': header }, true);
    await diff(before, withCode({ 'x-id': header }, true), 0);
    const lost = await diff(before, withCode({ 'x-id': header }, false), 2);
    expect(lost.changes[0]).toMatchObject({ kind: 'response-header-changed', status: '201', header: 'x-id' });
    const range = endpoint({ responses: { '2XX': response(text) } });
    await diff(range, withCode({}, true), 0);
    await diff(range, endpoint({ responses: { '2XX': response(text), 201: response(integer) } }), 2);
  });

  it('compares the overlaid documents and runs each transform once', async () => {
    const transformSpec = vi.fn((doc: Doc) => ({ ...doc, ...write(integer) }));
    await diff(write(text), write(integer), 0, { transformSpec });
    expect(transformSpec).toHaveBeenCalledTimes(2);
  });

  it('fails without a report for SDK approvals or a comparison failure', async () => {
    await diff(endpoint({}), endpoint({}), 3, { diff: { allow: [] } });
    await diff(endpoint({}), { openapi: '2.0' }, 3);
  });

  it('checks the effective server and authentication after an operation rename', async () => {
    const server = (name: string) => [{ url: 'https://' + name }];
    const old = endpoint({}, { servers: server('old.example') });
    await diff(old, endpoint({ operationId: 'savePet', servers: server('new.example') }), 2);
    const auth = (name: string) => ({
      components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name } } },
      security: [{ key: [] }],
    });
    await diff(endpoint({}), endpoint({ operationId: 'savePet' }, auth('X-Key')), 2);
    await diff(endpoint({}, auth('X-Key')), endpoint({}, auth('X-Token')), 2);
    await diff(endpoint({ security: [] }, auth('X-Key')), endpoint({ security: [] }, auth('X-Token')), 0);
  });

  it('uses request visibility for webhook payloads and response visibility for replies', async () => {
    const hook = (input: Doc, reply: Doc) => ({
      webhooks: {
        created: {
          post: {
            requestBody: { content: content(input) },
            responses: { 200: response(reply) },
          },
        },
      },
    });
    const visible = model({ id: text });
    const hiddenInReply = model({ id: { ...text, writeOnly: true } });
    const hiddenInPayload = model({ id: { ...text, readOnly: true } });
    await diff(hook(visible, hiddenInReply), hook(visible, visible), 2);
    await diff(hook(visible, visible), hook(hiddenInPayload, visible), 2);
    await diff(hook(visible, visible), hook(hiddenInReply, hiddenInPayload), 0);
  });

  it('reads webhook and callback payloads as values received by a client', async () => {
    const received = (schema: Doc) => ({ post: { requestBody: { content: content(schema) }, responses: ok } });
    const hook = (schema: Doc) => ({ webhooks: { created: received(schema) } });
    const callback = (schema: Doc) =>
      endpoint({ callbacks: { created: { '{$request.query.url}': received(schema) } } });
    for (const site of [hook, callback]) {
      await diff(site({ ...text, maxLength: 3 }), site(text), 2);
      await diff(site(text), site({ ...text, maxLength: 3 }), 1);
    }
  });
});

describe('wire comparison across component names and schema contexts', () => {
  it('pairs renamed schemes by their credentials, preserving scope checks', async () => {
    const apiKey = (key: string, name: string, scopes: string[] = []) =>
      endpoint(
        { security: [{ [key]: scopes }] },
        { components: { securitySchemes: { [key]: { type: 'apiKey', in: 'header', name } } } },
      );
    const old = apiKey('key', 'X-Key');
    await diff(old, apiKey('token', 'X-Key'), 0);
    await diff(old, apiKey('token', 'x-key'), 0);
    await diff(old, apiKey('token', 'X-Token'), 2);
    await diff(old, apiKey('token', 'X-Key', ['admin']), 2);
  });
  it('pairs renamed OAuth credentials independently of optional scope metadata', async () => {
    const oauth = (name: string, scopes: Doc, required = ['read'], tokenUrl = 'https://auth.example/token') =>
      endpoint(
        { security: [{ [name]: required }] },
        {
          components: {
            securitySchemes: {
              [name]: { type: 'oauth2', flows: { clientCredentials: { tokenUrl, scopes } } },
            },
          },
        },
      );
    const old = oauth('oauth', { read: 'Read pets' });
    const scopes = { read: 'Read', write: 'Create' };
    await diff(old, oauth('auth', scopes), 0);
    await diff(old, oauth('auth', { read: 'Read' }), 0);
    await diff(old, oauth('auth', scopes, ['read', 'write']), 2);
    await diff(old, oauth('auth', scopes, ['read'], 'https://other.example/token'), 2);
    await diff(old, oauth('auth', { write: 'Create' }), 2);
    await diff(old, oauth('oauth', { write: 'Create' }), 2);
  });

  it('keeps overlapping OAuth flow sets distinct when matching credentials', async () => {
    const clientCredentials = { tokenUrl: 'https://auth.example/token', scopes: {} };
    const authorizationCode = { ...clientCredentials, authorizationUrl: 'https://auth.example/authorize' };
    const auth = (extra: boolean) =>
      endpoint(
        { security: [{ B: [] }] },
        {
          components: {
            securitySchemes: {
              A: { type: 'oauth2', flows: { clientCredentials } },
              B: { type: 'oauth2', flows: { clientCredentials, ...(extra && { authorizationCode }) } },
            },
          },
        },
      );
    await diff(auth(true), auth(false), 2);
    await diff(auth(false), auth(true), 1);
    await diff(auth(true), auth(true), 0);
  });

  it('checks renamed OAuth flows against each operation’s actual alternatives', async () => {
    const clientCredentials = { tokenUrl: 'https://auth.example/token', scopes: { read: 'Read', write: 'Write' } };
    const authorizationCode = { ...clientCredentials, authorizationUrl: 'https://auth.example/authorize' };
    const auth = (name: string, extra: boolean, scopes = ['read']) =>
      endpoint(
        { security: [{ [name]: scopes }] },
        {
          components: {
            securitySchemes: {
              unrelated: { type: 'oauth2', flows: { authorizationCode } },
              [name]: { type: 'oauth2', flows: { clientCredentials, ...(extra && { authorizationCode }) } },
            },
          },
        },
      );
    const original = auth('oauth', false);
    const renamed = auth('auth', true);
    await diff(original, renamed, 1);
    await diff(renamed, original, 2);
    await diff(original, auth('auth', true, ['read', 'write']), 2);
  });

  it('checks reply headers as responses written by webhook and callback handlers', async () => {
    const received = (schema: Doc, required = false) => ({
      post: {
        responses: { 200: { description: 'OK', headers: { 'X-Meta': { required, content: content(schema) } } } },
      },
    });
    const hook = (schema: Doc, required?: boolean) => ({ webhooks: { created: received(schema, required) } });
    const callback = (schema: Doc, required?: boolean) =>
      endpoint({ callbacks: { created: { '{$request.query.url}': received(schema, required) } } });
    for (const site of [hook, callback]) {
      const old = site(model({ id: text }));
      const readOnly = site(model({ id: text, token: { ...text, readOnly: true } }));
      const writeOnly = site(model({ id: text, token: { ...text, writeOnly: true } }));
      const report = await diff(old, readOnly, 2);
      expect(report.changes).toMatchObject([
        { kind: 'response-header-changed', keyword: 'properties', classification: 'breaking' },
        { kind: 'response-header-changed', keyword: 'required', classification: 'breaking' },
      ]);
      await diff(old, writeOnly, 0);
      await diff(old, site(model({ id: text }), true), 2);
    }
  });

  it('checks required names only on the side that can see the field', async () => {
    const regular = model({ id: text });
    const secret = model({ id: { ...text, writeOnly: true } });
    const generated = model({ id: { ...text, readOnly: true } });
    await diff(read(regular), read(secret), 2);
    await diff(read(secret), read(regular), 1);
    await diff(write(generated), write(regular), 2);
    await diff(write(regular), write(generated), 2);
    await diff(read(regular), read(generated), 0);
    await diff(write(regular), write(secret), 0);
    await diff(
      read(model({ id: ref('Id') }), { Id: text }),
      read(model({ id: ref('Id') }), { Id: { ...text, writeOnly: true } }),
      2,
    );
  });
  it.each(['contains', 'if', 'then', 'else', 'not'])('counts edits to descriptions inside %s', async (key) => {
    const schema = (description: string) => read({ type: 'array', [key]: { ...text, description } });
    expect((await diff(schema('a'), schema('b'), 0)).summary.documentation).toBe(1);
  });
});

describe('response ranges in wire mode', () => {
  it('matches ranges by normalized status and compares the bodies and overrides', async () => {
    const range = (status: string, schema: Doc, overrides: Doc = {}) =>
      endpoint({ responses: { [status]: response(schema), ...overrides } });
    await diff(range('2xx', text), range('2XX', text), 0);
    const report = await diff(range('2xx', text), range('2xx', integer), 2);
    expect(report.changes).toMatchObject([{ status: '2XX', kind: 'response-body-changed' }]);
    await diff(range('2Xx', text), range('2xx', text, { 201: response(integer) }), 2);
    await diff(range('4xx', text), range('4XX', integer), 2);
  });
});
