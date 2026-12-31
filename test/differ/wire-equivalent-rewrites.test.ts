import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const status = { ...string, enum: ['available', 'sold'], description: 'Pet status' };
const root = '/paths/~1pets/post/requestBody/content/application~1json/schema';

const versions = ['3.0.3', '3.1.0'];
const closed = { ...string, enum: ['available', 'sold'] };
const owner = { type: 'object', required: ['id'], properties: { id: string } };
const names = [root + '/required/1', root + '/properties/name'];
const rule = (pointer: string) => ({
  operation: 'POST /pets',
  kind: 'request-body-changed',
  pointer,
  reason: 'Accepted.',
});
const located = (changes: ReturnType<typeof diffWire>['changes']) =>
  changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);

async function request(value: object, name: boolean, openapi = '3.1.0', key = 'status') {
  const properties = { [key]: value, ...(name && { name: string }) };
  const schema = { type: 'object', required: Object.keys(properties), properties };
  const requestBody = { content: { 'application/json': { schema } } };
  const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'OK' } } };
  const doc = { openapi, info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } } };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it.each([
  [status, { anyOf: [status, string], description: status.description }],
  [{ type: ['string', 'null'] }, { anyOf: [string, { type: 'null' }] }],
])('ignores equivalent declarations beside an independent edit (#1029) %j', async (before, after) => {
  const old = await request(before, false);
  const next = await request(after, true);
  const pointers = [root + '/required/1', root + '/properties/name'];
  const rules = pointers.map((pointer) => ({
    operation: 'POST /pets',
    kind: 'request-body-changed',
    pointer,
    reason: 'Pets need names.',
  }));
  const changes = diffWire(old, next, true).changes;
  expect(changes.map((change) => change.newPointer)).toEqual(pointers);
  expect(reviewWireChanges(changes, rules)).toMatchObject({ failed: false, approvedBreaking: 2 });
  expect(diffWire(next, old, true).changes.map((change) => change.oldPointer)).toEqual(pointers);
});

it('keeps both edits when the rewritten property also changes what it accepts', async () => {
  const old = await request({ ...string, maxLength: 10 }, false);
  const next = await request({ ...string, minLength: 1 }, true);
  const changes = diffWire(old, next, true).changes;
  expect(changes).toContainEqual(expect.objectContaining({ keyword: 'maxLength', classification: 'additive' }));
  expect(changes).toContainEqual(expect.objectContaining({ keyword: 'minLength', classification: 'breaking' }));
});

it.each(versions)('lists only the real edit of a property that is also rewritten (OpenAPI %s)', async (openapi) => {
  const limit = root + '/properties/status/maxLength';
  const opened = { anyOf: [closed, string], maxLength: 5 };
  const old = await request(closed, false, openapi);
  const alone = await request(opened, false, openapi);
  const changes = diffWire(old, alone, true).changes;
  expect(located(changes)).toEqual([['breaking', 'maxLength', undefined, limit]]);
  expect(reviewWireChanges(changes, [rule(limit)])).toMatchObject({ failed: false, approvedBreaking: 1 });
  const named = await request(opened, true, openapi);
  const beside = diffWire(old, named, true).changes;
  expect(located(beside)).toEqual([
    ['breaking', 'required', undefined, names[0]],
    ['breaking', 'maxLength', undefined, limit],
    ['breaking', 'properties', undefined, names[1]],
  ]);
  expect(reviewWireChanges(beside, [...names, limit].map(rule))).toMatchObject({ failed: false, approvedBreaking: 3 });
});

it.each(versions)('lists two real edits of a property that is also rewritten (OpenAPI %s)', async (openapi) => {
  const old = await request(closed, false, openapi);
  const next = await request({ anyOf: [closed, string], maxLength: 20, minLength: 1 }, false, openapi);
  expect(located(diffWire(old, next, true).changes)).toEqual([
    ['breaking', 'maxLength', undefined, root + '/properties/status/maxLength'],
    ['breaking', 'minLength', undefined, root + '/properties/status/minLength'],
  ]);
});

it('lists only the real edit beside a rewrite of two keywords in one declaration', async () => {
  const old = await request({ ...string, enum: ['sold'] }, false);
  const next = await request({ ...string, const: 'sold', maxLength: 5 }, false);
  const limit = root + '/properties/status/maxLength';
  expect(located(diffWire(old, next, true).changes)).toEqual([['breaking', 'maxLength', undefined, limit]]);
  expect(located(diffWire(next, old, true).changes)).toEqual([['additive', 'maxLength', limit, undefined]]);
});

it.each(versions)('ignores a schema moved into allOf beside an independent edit (OpenAPI %s)', async (openapi) => {
  const old = await request(owner, false, openapi, 'owner');
  const split = { type: 'object', allOf: [{ properties: owner.properties }, { required: owner.required }] };
  for (const wrapper of [{ allOf: [owner] }, split]) {
    expect(diffWire(old, await request(wrapper, false, openapi, 'owner'), true).changes).toEqual([]);
    const next = await request(wrapper, true, openapi, 'owner');
    const changes = diffWire(old, next, true).changes;
    expect(changes.map((change) => change.newPointer)).toEqual(names);
    expect(reviewWireChanges(changes, names.map(rule))).toMatchObject({ failed: false, approvedBreaking: 2 });
    expect(diffWire(next, old, true).changes.map((change) => change.oldPointer)).toEqual(names);
  }
});

it('lists a real keyword beside a schema moved into allOf', async () => {
  const old = await request(owner, false, '3.1.0', 'owner');
  const next = await request({ allOf: [owner], maxProperties: 3 }, true, '3.1.0', 'owner');
  expect(diffWire(old, next, true).changes.map((change) => change.newPointer)).toEqual([
    names[0],
    root + '/properties/owner/maxProperties',
    names[1],
  ]);
});

it.each([false, true])('keeps a rewrite when the other edits do not give the site verdict (name %s)', async (name) => {
  // The site reads an opened enum beside a changed limit as a break in each
  // direction. Without the limit, a request accepts more, and that is additive.
  const old = await request({ anyOf: [closed, string], maxLength: 5 }, name);
  const next = await request(closed, false);
  const changes = diffWire(old, next, true).changes;
  expect(located(changes.filter((change) => change.classification === 'breaking'))).toEqual([
    ['breaking', 'enum', undefined, root + '/properties/status/enum'],
  ]);
  expect(changes).toContainEqual(
    expect.objectContaining({
      classification: 'additive',
      keyword: 'maxLength',
      oldPointer: root + '/properties/status/maxLength',
    }),
  );
});

const limit = (maxLength: number) => ({ ...string, maxLength });
const responseRoot = '/paths/~1pets/get/responses/200/content/application~1json/schema';

/** The same `status` schema as a request body or as a response body. */
async function body(site: 'request' | 'response', status: object) {
  if (site === 'request') return request(status, false);
  const schema = { type: 'object', required: ['status'], properties: { status } };
  const responses = { 200: { description: 'OK', content: { 'application/json': { schema } } } };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { get: { operationId: 'getPet', responses } } },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

// Each branch accepts strings of up to nine characters. Thus one branch that
// moves into `allOf` and gets shorter is no change while a second branch
// stays. A new limit on the union hides each move in the new document.
const masks = { const: { const: 'z' }, enum: { enum: ['z'] }, maxLength: { maxLength: 1 } };
const hidden = (['const', 'enum', 'maxLength'] as const).flatMap((mask) =>
  ([2, 3] as const).flatMap((count) => (['request', 'response'] as const).map((site) => [mask, count, site] as const)),
);

it.each(hidden)(
  'lists branch moves that break a site only together (new %s, %i branches, %s)',
  async (mask, count, site) => {
    const branches = Array.from({ length: count }, () => limit(9));
    const shorter = branches.map(() => ({ allOf: [limit(2)] }));
    const old = await body(site, { anyOf: branches });
    const next = await body(site, { anyOf: shorter, ...masks[mask] });
    // A request breaks when it accepts less, a response when it returns more.
    const changes = (site === 'request' ? diffWire(old, next, true) : diffWire(next, old, true)).changes;
    const status = (site === 'request' ? root : responseRoot) + '/properties/status';
    const rule = {
      operation: site === 'request' ? 'POST /pets' : 'GET /pets',
      kind: site + '-body-changed',
      pointer: status + '/' + mask,
      reason: 'Accepted.',
    };
    const review = reviewWireChanges(changes, [rule]);
    expect(review).toMatchObject({ failed: true, approvedBreaking: 1 });
    const open = review.changes.filter((change) => change.classification === 'breaking' && !change.approval);
    // The break of each branch is the shorter limit inside the part that
    // moves (#1069). The document with the `allOf` member gives its pointer.
    const limits = open.map((change) => (site === 'request' ? change.newPointer : change.oldPointer));
    for (const index of branches.keys()) {
      expect(limits).toContain(status + '/anyOf/' + index + '/allOf/0/maxLength');
    }
  },
);

it.each(['request', 'response'] as const)(
  'still skips branch moves that are no change beside a new limit (%s)',
  async (site) => {
    const status = (site === 'request' ? root : responseRoot) + '/properties/status';
    const old = await body(site, { anyOf: [limit(9), limit(9)] });
    // All branches keep their limits, or one branch still accepts each string.
    for (const branches of [
      [{ allOf: [limit(9)] }, { allOf: [limit(9)] }],
      [{ allOf: [limit(2)] }, limit(9)],
    ]) {
      const next = await body(site, { anyOf: branches, maxLength: 1 });
      const changes = (site === 'request' ? diffWire(old, next, true) : diffWire(next, old, true)).changes;
      expect(changes.map((change) => [change.classification, change.newPointer ?? change.oldPointer])).toEqual([
        ['breaking', status + '/maxLength'],
      ]);
    }
  },
);

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const person = { type: 'object', properties: { id: string } };

/** An open object body with components, as a request or as a response. */
async function open(site: 'request' | 'response', properties: object, schemas: object = {}) {
  const content = { 'application/json': { schema: { type: 'object', properties } } };
  const ok = { description: 'OK' };
  const operation =
    site === 'request'
      ? { post: { operationId: 'createPet', requestBody: { content }, responses: { 204: ok } } }
      : { get: { operationId: 'getPet', responses: { 200: { ...ok, content } } } };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': operation },
    components: { schemas },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it.each([
  ['a new component', 'owner', { owner: ref('Owner') }, { Owner: person }],
  [
    'a chain of two new components',
    'owner',
    { owner: ref('Owner') },
    { Owner: { type: 'object', properties: { home: ref('Address') } }, Address: person },
  ],
  ['a new component in its items', 'owners', { owners: { type: 'array', items: ref('Owner') } }, { Owner: person }],
])('keeps a relaxed limit additive beside a break that refers to %s', async (_, key, property, schemas) => {
  // A new optional property of an open object rejects requests that sent
  // another value under that name. The longer `name` is additive.
  const old = await open('request', { name: limit(5) });
  const next = await open('request', { name: limit(9), ...property }, schemas);
  const changes = diffWire(old, next, true).changes;
  expect(located(changes)).toEqual([
    ['additive', 'maxLength', root + '/properties/name/maxLength', root + '/properties/name/maxLength'],
    ['breaking', 'properties', undefined, root + '/properties/' + key],
  ]);
  expect(reviewWireChanges(changes, [rule(root + '/properties/' + key)])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
  });
  // The mirror: a response loses the property, and its `name` gets shorter.
  const wide = await open('response', { name: limit(9), ...property }, schemas);
  const narrow = await open('response', { name: limit(5) });
  expect(located(diffWire(wide, narrow, true).changes)).toEqual([
    ['additive', 'maxLength', responseRoot + '/properties/name/maxLength', responseRoot + '/properties/name/maxLength'],
    ['breaking', 'properties', responseRoot + '/properties/' + key, undefined],
  ]);
});

it.each(['request', 'response'] as const)(
  'keeps a limit additive beside a variant that only one document declares (%s)',
  async (site) => {
    const variant = (kind: string) => ({
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: { kind: { ...string, enum: [kind] } },
    });
    const one = await open(site, { name: limit(9), pet: { oneOf: [ref('Cat')] } }, { Cat: variant('cat') });
    const two = await open(
      site,
      { name: limit(5), pet: { oneOf: [ref('Cat'), ref('Bird')] } },
      { Cat: variant('cat'), Bird: variant('bird') },
    );
    // A request breaks when the variant goes away, a response when it comes.
    const changes = (site === 'request' ? diffWire(two, one, true) : diffWire(one, two, true)).changes;
    const body = site === 'request' ? root : responseRoot;
    expect(located(changes)).toEqual([
      ['additive', 'maxLength', body + '/properties/name/maxLength', body + '/properties/name/maxLength'],
      ['breaking', 'oneOf', body + '/properties/pet/oneOf', body + '/properties/pet/oneOf'],
    ]);
  },
);
