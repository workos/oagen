import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import type { DiffConfig } from '../../src/differ/types.js';

const operation = 'POST /pets';
const root = '/paths/~1pets/post/requestBody/content/application~1json/schema';
const reason = 'The API already rejects invalid addresses.';
const approve = (pointer: string) => ({ operation, kind: 'request-body-changed', pointer, reason });
const string = { type: 'string' };
const email = { ...string, format: 'email' };
const short = { ...string, maxLength: 10 };
const body = (properties: object) => ({ type: 'object', properties });

function request(schema: object, components = {}) {
  const requestBody = { required: true, content: { 'application/json': { schema } } };
  const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'OK' } } };
  return { paths: { '/pets': { post } }, components };
}

afterEach(() => vi.restoreAllMocks());

async function run(before: object, after: object, exitCode: number, diff?: DiffConfig, wire = true) {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-wire-'));
  function write(name: string, content: object) {
    const file = join(dir, name + '.json');
    writeFileSync(file, JSON.stringify({ openapi: '3.1.0', info: { title: 'Pets', version: '1' }, ...content }));
    return file;
  }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  log.mockClear();
  try {
    await expect(
      diffCommand({ old: write('before', before), new: write('after', after), wire, diff }),
    ).rejects.toMatchObject({ exitCode });
    expect(log).toHaveBeenCalledTimes(1);
    return JSON.parse(log.mock.calls[0][0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('reports and approves each changed keyword independently (#966)', async () => {
  const before = request(body({ name: string, tag: string }));
  const after = request(body({ name: email, tag: short }));
  const format = approve(root + '/properties/name/format');
  const limit = approve(root + '/properties/tag/maxLength');
  const report = await run(before, after, 2, { wireAllow: [format] });
  expect(report.reportVersion).toBe(2);
  expect(report.changes).toEqual([
    {
      kind: format.kind,
      operation,
      classification: 'breaking',
      keyword: 'format',
      newPointer: format.pointer,
      approval: { index: 0, reason },
    },
    {
      kind: limit.kind,
      operation,
      classification: 'breaking',
      keyword: 'maxLength',
      newPointer: limit.pointer,
      approval: null,
    },
  ]);
  expect(report.summary).toMatchObject({ breaking: 2, approvedBreaking: 1, unapprovedBreaking: 1 });
  const allowed = await run(before, after, 1, { wireAllow: [format, limit], allow: [] });
  expect(allowed.summary).toMatchObject({ breaking: 2, approvedBreaking: 2, unapprovedBreaking: 0 });
  await run(before, after, 2, { wireAllow: [approve(root)] });
  await run(before, before, 2, { wireAllow: [format] });
  await run(before, before, 2, { wireAllow: [{ ...format, reason: ' ' }] });
  await run(before, before, 0, { wireAllow: [format] }, false);
});

it('distinguishes tightening and widening on one property, including a removal', async () => {
  const before = request(body({ name: short }));
  const after = request(body({ name: email }));
  const report = await run(before, after, 1, { wireAllow: [approve(root + '/properties/name/format')] });
  expect(report.changes).toMatchObject([
    { keyword: 'maxLength', oldPointer: root + '/properties/name/maxLength', classification: 'additive' },
    { keyword: 'format', classification: 'breaking' },
  ]);
  expect(report.changes[0]).not.toHaveProperty('newPointer');
});

it('uses escaped component paths and terminates on recursive references', async () => {
  const ref = { $ref: '#/components/schemas/Pet' };
  const doc = (name: object) => request(ref, { schemas: { Pet: body({ parent: ref, 'n/~': name }) } });
  const pointer = '/components/schemas/Pet/properties/n~1~0/maxLength';
  const report = await run(doc(short), doc({ ...string, maxLength: 2 }), 1, { wireAllow: [approve(pointer)] });
  expect(report.changes).toMatchObject([{ oldPointer: pointer, newPointer: pointer, keyword: 'maxLength' }]);
});

it('can approve removal of a response by its old pointer', async () => {
  const before = request(body({}));
  const next = request(body({}));
  Object.assign(before.paths['/pets'].post.responses, { 200: { description: 'OK' } });
  const rule = { ...approve('/paths/~1pets/post/responses/200'), kind: 'response-removed' };
  const report = await run(before, next, 1, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([{ oldPointer: rule.pointer, approval: { reason } }]);
  expect(report.changes[0]).not.toHaveProperty('newPointer');
});

it('keeps a reference sibling separate from a change in the component', async () => {
  const ref = { $ref: '#/components/schemas/Name' };
  const before = request(ref, { schemas: { Name: string } });
  const after = request({ ...ref, maxLength: 10 }, { schemas: { Name: email } });
  const rule = approve('/components/schemas/Name/format');
  const report = await run(before, after, 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { newPointer: rule.pointer, approval: { reason } },
    { newPointer: root + '/maxLength', approval: null },
  ]);
});

it('keeps two properties separate when the properties map is new', async () => {
  const before = request({ type: 'object' });
  const after = request(body({ tag: string, name: string }));
  const rule = approve(root + '/properties/tag');
  const report = await run(before, after, 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { newPointer: rule.pointer, approval: { reason } },
    { newPointer: root + '/properties/name', approval: null },
  ]);
});

it('locates distinct response body and header edits without duplicating them', async () => {
  function response(schema: object) {
    const headers = { 'X-Id': { schema } };
    const content = { 'application/json': { schema } };
    const responses = { 200: { description: 'OK', headers, content } };
    return { paths: { '/pets': { post: { operationId: 'createPet', responses } } } };
  }
  const prefix = '/paths/~1pets/post/responses/200';
  const rule = { ...approve(prefix + '/content/application~1json/schema/maxLength'), kind: 'response-body-changed' };
  const report = await run(response(short), response(string), 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { oldPointer: rule.pointer, kind: rule.kind, approval: { reason } },
    { oldPointer: prefix + '/headers/X-Id/schema/maxLength', kind: 'response-header-changed', approval: null },
  ]);
});

it('requires separate approvals for uses of a shared security scheme', async () => {
  function spec(name: string) {
    const securitySchemes = { apiKey: { type: 'apiKey', in: 'header', name } };
    const doc = request(body({}));
    const get = { operationId: 'listPets', responses: { 200: { description: 'OK' } } };
    Object.assign(doc.paths['/pets'], { get });
    return { ...doc, security: [{ apiKey: [] }], components: { securitySchemes } };
  }
  const pointer = '/components/securitySchemes/apiKey/name';
  const rule = { ...approve(pointer), kind: 'security-scheme-modified' };
  const report = await run(spec('X-Key'), spec('X-Api-Key'), 2, { wireAllow: [rule] });
  expect(report.changes).toHaveLength(2);
  expect(report.changes).toContainEqual(
    expect.objectContaining({ operation: 'GET /pets', newPointer: pointer, approval: null }),
  );
  expect(report.summary).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 1 });
});

it('matches server variable changes by exact source position', async () => {
  function spec(values: string[]) {
    const url = 'https://{region}.example.com';
    const variables = { region: { default: 'eu', enum: values } };
    return { ...request(body({})), servers: [{ url }, { url, variables }] };
  }
  const prefix = '/servers/1/variables/region/enum/';
  const rule = { ...approve(prefix + '1'), kind: 'server-modified' };
  const report = await run(spec(['eu', 'us', 'au']), spec(['eu']), 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { keyword: 'enum', oldPointer: rule.pointer, approval: { reason } },
    { keyword: 'enum', oldPointer: prefix + '2', approval: null },
  ]);
});

it('retains changes on intermediate references even when the target also changes', async () => {
  const alias = { $ref: '#/components/schemas/Alias' };
  const ref = { $ref: '#/components/schemas/Name' };
  const before = request(alias, { schemas: { Alias: ref, Name: string } });
  const after = request(alias, { schemas: { Alias: { ...ref, maxLength: 10 }, Name: email } });
  const rule = approve('/components/schemas/Name/format');
  const report = await run(before, after, 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { newPointer: rule.pointer, approval: { reason } },
    { newPointer: '/components/schemas/Alias/maxLength', approval: null },
  ]);
});

it('matches each reference sibling once when its schema is inlined', async () => {
  const ref = { $ref: '#/components/schemas/Name', maxLength: 30 };
  const before = request(ref, { schemas: { Name: string } });
  const after = request({ ...email, maxLength: 10 });
  const rule = approve(root + '/format');
  const report = await run(before, after, 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { newPointer: rule.pointer, approval: { reason } },
    { oldPointer: root + '/maxLength', newPointer: root + '/maxLength', approval: null },
  ]);
});

it('locates each newly required property and ignores reordered existing names', async () => {
  const schema = body({ name: string, tag: string, id: string });
  const after = request({ ...schema, required: ['name', 'id', 'tag'] });
  const rule = approve(root + '/required/0');
  const before = request({ ...schema, required: ['id'] });
  const report = await run(before, after, 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { keyword: 'required', newPointer: rule.pointer, approval: { reason } },
    { keyword: 'required', newPointer: root + '/required/2', approval: null },
  ]);
  const firstList = await run(request(schema), after, 2, { wireAllow: [rule] });
  expect(firstList.summary).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 2 });
});

it('separates compatible multipart header changes from unrelated breaks', async () => {
  function form(required: boolean, id: object) {
    const encoding = { name: { headers: { 'X-Meta': { required, schema: string } } } };
    const content = { 'multipart/form-data': { schema: body({ id, name: string }), encoding } };
    const post = { operationId: 'createPet', requestBody: { content }, responses: { 204: { description: 'OK' } } };
    return { paths: { '/pets': { post } } };
  }
  const prefix = '/paths/~1pets/post/requestBody/content/multipart~1form-data';
  const rule = approve(prefix + '/schema/properties/id/format');
  const report = await run(form(true, string), form(false, email), 1, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { newPointer: rule.pointer, approval: { reason } },
    { newPointer: prefix + '/encoding/name/headers/X-Meta/required', classification: 'additive' },
  ]);
  await run(form(false, string), form(true, email), 2, { wireAllow: [rule] });
});

it('checks each OAuth flow URL independently of additive settings', async () => {
  function spec(host: string, refresh?: string) {
    const authorizationCode = {
      authorizationUrl: host + '/authorize',
      tokenUrl: host + '/token',
      refreshUrl: refresh,
      scopes: { read: 'Read pets' },
    };
    const securitySchemes = { auth: { type: 'oauth2', flows: { authorizationCode } } };
    return { ...request(body({})), security: [{ auth: ['read'] }], components: { securitySchemes } };
  }
  const prefix = '/components/securitySchemes/auth/flows/authorizationCode/';
  const rule = { ...approve(prefix + 'authorizationUrl'), kind: 'security-scheme-modified' };
  const before = spec('https://old.example.com');
  const after = spec('https://new.example.com', 'https://new.example.com/refresh');
  const report = await run(before, after, 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { keyword: 'authorizationUrl', newPointer: rule.pointer, approval: { reason } },
    { keyword: 'tokenUrl', newPointer: prefix + 'tokenUrl', approval: null, classification: 'breaking' },
    { keyword: 'refreshUrl', newPointer: prefix + 'refreshUrl', classification: 'additive' },
  ]);
});

it('locates a response default inside an added allOf member behind a reference', async () => {
  function spec(add: boolean) {
    const Status = {
      type: 'string',
      maxLength: add ? 20 : 10,
      ...(add && { allOf: [{ allOf: [{ default: 'ok' }] }] }),
    };
    const schema = { $ref: '#/components/schemas/Status' };
    const content = { 'application/json': { schema } };
    const response = { description: 'OK', content };
    const get = { operationId: 'listPets', summary: add ? 'New' : 'Old', responses: { default: response } };
    return { paths: { '/pets': { get } }, components: { schemas: { Status } } };
  }
  const report = await run(spec(false), spec(true), 2);
  expect(
    report.changes.filter((change: { classification: string }) => change.classification === 'documentation'),
  ).toMatchObject([
    { keyword: 'summary', newPointer: '/paths/~1pets/get/summary' },
    { keyword: 'default', newPointer: '/components/schemas/Status/allOf/0/allOf/0/default' },
  ]);
});

it('separates constraints on added allOf members from edits to existing members', async () => {
  const before = request({ allOf: [string] });
  const after = request({ allOf: [email, { maxLength: 10 }] });
  const rule = approve(root + '/allOf/0/format');
  const report = await run(before, after, 2, { wireAllow: [rule] });
  expect(report.changes).toMatchObject([
    { newPointer: rule.pointer, approval: { reason } },
    { newPointer: root + '/allOf/1', classification: 'breaking', approval: null },
  ]);
  const added = await run(request(string), request({ ...string, allOf: [{ format: 'email' }, { maxLength: 10 }] }), 2, {
    wireAllow: [approve(root + '/allOf/0')],
  });
  expect(added.summary).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 1 });
});

it('matches only the declared operationId of the current operation, or the old one on removal', async () => {
  const before = request(string);
  const after = request(short);
  const rule = { ...approve(root + '/maxLength'), operation: 'createPet' };
  await run(before, after, 1, { wireAllow: [rule] });
  after.paths['/pets'].post.operationId = 'savePet';
  await run(before, after, 2, { wireAllow: [rule] });
  await run(before, after, 1, { wireAllow: [{ ...rule, operation: 'savePet' }] });
  await run(before, { paths: {} }, 1, {
    wireAllow: [{ ...rule, kind: 'operation-removed', pointer: '/paths/~1pets/post' }],
  });
});

it('requires one approval per response status and header for a shared declaration', async () => {
  function spec(Name: object) {
    const schema = { $ref: '#/components/schemas/Name' };
    const headers = { 'X-Id': { schema }, 'X-Tag': { schema } };
    const content = { 'application/json': { schema } };
    const response = { description: 'OK', content, headers };
    const post = { operationId: 'createPet', responses: { 200: response, 201: response } };
    return { paths: { '/pets': { post } }, components: { schemas: { Name } } };
  }
  const rule = { ...approve('/components/schemas/Name/maxLength'), kind: 'response-body-changed' };
  const ambiguous = await run(spec(short), spec(string), 2, { wireAllow: [rule] });
  expect(ambiguous.approvals.invalid[0]).toContain('matches more than one break');
  const rules = ['200', '201'].flatMap((status) => [
    { ...rule, status },
    ...['x-id', 'x-tag'].map((header) => ({ ...rule, kind: 'response-header-changed', status, header })),
  ]);
  const report = await run(spec(short), spec(string), 1, { wireAllow: rules });
  expect(report.summary.approvedBreaking).toBe(6);
  await run(spec(short), spec(string), 2, { wireAllow: rules.slice(1) });
});

it('distinguishes query parameters using the same schema', async () => {
  function spec(Age: object) {
    const schema = { $ref: '#/components/schemas/Age' };
    const parameters = ['minAge', 'maxAge'].map((name) => ({ name, in: 'query', schema }));
    const doc = request(string, { schemas: { Age } });
    Object.assign(doc.paths['/pets'].post, { parameters });
    return doc;
  }
  const rule = { ...approve('/components/schemas/Age/maximum'), kind: 'parameter-changed' };
  const wireAllow = ['query:minAge', 'query:maxAge'].map((parameter) => ({ ...rule, parameter }));
  const age = { type: 'integer' };
  await run(spec(age), spec({ ...age, maximum: 30 }), 1, { wireAllow });
});

it.each(['oneOf', 'anyOf'])('keeps an existing response break visible when extending %s', async (keyword) => {
  function spec(added: boolean, inline: boolean, front: boolean) {
    const variant = (name: string, required = ['kind']) => ({
      ...body({ kind: { ...string, enum: [name] }, name: string }),
      required,
    });
    const schemas = {
      Cat: variant('cat', added ? ['kind'] : ['kind', 'name']),
      Dog: variant('dog'),
      Fish: variant('fish'),
    };
    const names = ['Cat', 'Dog'] as (keyof typeof schemas)[];
    if (added) names.splice(front ? 0 : 2, 0, 'Fish');
    const schema = {
      [keyword]: names.map((name) => (inline ? schemas[name] : { $ref: '#/components/schemas/' + name })),
    };
    const content = { 'application/json': { schema } };
    const post = { operationId: 'createPet', responses: { 200: { description: 'OK', content } } };
    return { paths: { '/pets': { post } }, components: inline ? {} : { schemas } };
  }
  const pointer = '/paths/~1pets/post/responses/200/content/application~1json/schema/' + keyword;
  const rule = { ...approve(pointer), kind: 'response-body-changed' };
  for (const inline of [false, true]) {
    for (const front of [false, true]) {
      const report = await run(spec(false, inline, front), spec(true, inline, front), 2, { wireAllow: [rule] });
      const oldPointer = (inline ? pointer + '/0' : '/components/schemas/Cat') + '/required/1';
      expect(report.changes).toContainEqual(
        expect.objectContaining({ oldPointer, classification: 'breaking', approval: null }),
      );
      expect(report.summary).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 1 });
    }
  }
});

it('keeps tuple slot constraints separate from prefix length changes', async () => {
  const base = { type: 'array', items: { type: 'integer' } };
  const before = request({ ...base, prefixItems: [string] });
  const after = request({ ...base, prefixItems: [short, string] });
  const report = await run(before, after, 2, { wireAllow: [approve(root + '/prefixItems')] });
  expect(report.changes).toContainEqual(
    expect.objectContaining({ newPointer: root + '/prefixItems/0/maxLength', approval: null }),
  );
  expect(report.summary).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 1 });
});

it('locates defaults on the API-sent side and preserves each header spelling', async () => {
  function spec(name: string, value: string) {
    const schema = { ...string, default: value };
    const content = { 'application/json': { schema } };
    const response = { description: 'OK', headers: { [name]: { schema } } };
    const get = { operationId: 'listPets', responses: { 200: response } };
    const post = { requestBody: { content }, responses: { 204: { description: 'OK' } } };
    return { paths: { '/pets': { get } }, webhooks: { adopted: { post } } };
  }
  const report = await run(spec('X-Id', 'old'), spec('x-id', 'new'), 0);
  const headers = '/paths/~1pets/get/responses/200/headers/';
  expect(report.changes).toMatchObject([
    { keyword: 'default', oldPointer: headers + 'X-Id/schema/default', newPointer: headers + 'x-id/schema/default' },
    { keyword: 'default', newPointer: '/webhooks/adopted/post/requestBody/content/application~1json/schema/default' },
  ]);
});

it('can approve each original constraint when two fields move into one shared declaration', async () => {
  const before = request(body({ name: short, tag: short }));
  const ref = { $ref: '#/components/schemas/Name' };
  const after = request(body({ name: ref, tag: ref }), { schemas: { Name: { ...string, maxLength: 5 } } });
  const rule = approve('/components/schemas/Name/maxLength');
  const ambiguous = await run(before, after, 2, { wireAllow: [rule] });
  expect(ambiguous.approvals.invalid[0]).toContain('matches more than one break');
  const wireAllow = ['name', 'tag'].map((name) => ({
    ...rule,
    oldPointer: root + '/properties/' + name + '/maxLength',
  }));
  const partial = await run(before, after, 2, { wireAllow: wireAllow.slice(0, 1) });
  expect(partial.summary).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 1 });
  await run(before, after, 1, { wireAllow });
  const added = await run(request(body({ name: string, tag: string })), after, 1, { wireAllow: [rule] });
  expect(added.summary).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 0 });
});

it('distinguishes a new keyword from a modified one at the same target', async () => {
  const before = request(body({ name: short, tag: string }));
  const ref = { $ref: '#/components/schemas/Name' };
  const after = request(body({ name: ref, tag: ref }), { schemas: { Name: { ...string, maxLength: 5 } } });
  const rule = approve('/components/schemas/Name/maxLength');
  const wireAllow = [root + '/properties/name/maxLength', null].map((oldPointer) => ({ ...rule, oldPointer }));
  await run(before, after, 1, { wireAllow });
});
