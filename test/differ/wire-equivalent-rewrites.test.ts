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
