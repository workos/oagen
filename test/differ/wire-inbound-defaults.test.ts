import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

it.each(['webhook', 'callback'])('reports defaults from the %s receiver’s perspective', async (kind) => {
  const endpoint = async (payload?: string, reply?: string, parameter?: string) => {
    const body = (value?: string) => ({
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: { status: { type: 'string', ...(value && { default: value }) } },
          },
        },
      },
    });
    const post = {
      parameters: [
        { name: 'X-Id', in: 'header', schema: { type: 'string', ...(parameter && { default: parameter }) } },
      ],
      requestBody: { $ref: '#/components/requestBodies/Event' },
      responses: { 200: { description: 'OK', ...body(reply) } },
    };
    const owner = {
      operationId: 'createPet',
      callbacks: { adopted: { '{$request.body#/callbackUrl}': { post } } },
      responses: { 201: { description: 'Created' } },
    };
    const doc = {
      openapi: kind === 'callback' ? '3.0.3' : '3.1.0',
      info: { title: 'Pets', version: '1' },
      components: { requestBodies: { Event: body(payload) } },
      ...(kind === 'webhook'
        ? { paths: {}, webhooks: { petAdded: { post } } }
        : { paths: { '/pets': { post: owner } } }),
    };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
    return { doc, spec };
  };
  const before = await endpoint('available', 'ok');
  for (const after of [
    await endpoint('pending', 'ok'),
    await endpoint(undefined, 'ok'),
    await endpoint('available', 'ok', 'id'),
  ]) {
    for (const report of [diffWire(before, after), diffWire(after, before)]) {
      expect(report.changes).toMatchObject([{ kind: 'documentation-changed', classification: 'documentation' }]);
    }
  }
  expect(diffWire(before, await endpoint('available', 'ack')).changes).toMatchObject([
    { kind: 'response-body-changed', classification: 'additive' },
  ]);
});
