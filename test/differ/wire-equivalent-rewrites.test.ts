import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const status = { ...string, enum: ['available', 'sold'], description: 'Pet status' };
const root = '/paths/~1pets/post/requestBody/content/application~1json/schema';

async function request(value: object, name: boolean) {
  const properties = { status: value, ...(name && { name: string }) };
  const schema = { type: 'object', required: Object.keys(properties), properties };
  const requestBody = { content: { 'application/json': { schema } } };
  const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'OK' } } };
  const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } } };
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
