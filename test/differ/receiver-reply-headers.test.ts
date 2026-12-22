import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const optional = { schema: string };
const required = { ...optional, required: true };
const name = 'X-Receipt-Id';

describe.each(['webhook', 'callback'])('%s reply headers (#989)', (kind) => {
  function parse(headers: Record<string, unknown>, receipt?: unknown) {
    const response = { description: 'Received', headers };
    const post = { responses: { 200: { $ref: '#/components/responses/Ack' } } };
    const owner = {
      operationId: 'createPet',
      callbacks: { adopted: { '{$request.body#/callbackUrl}': { post } } },
      responses: { 201: { description: 'Created' } },
    };
    const doc = {
      openapi: kind === 'callback' ? '3.0.3' : '3.1.0',
      info: { title: 'Pets', version: '1' },
      components: { responses: { Ack: response }, headers: receipt ? { Receipt: receipt } : {} },
      ...(kind === 'webhook'
        ? { paths: {}, webhooks: { petAdopted: { post } } }
        : { paths: { '/pets': { post: owner } } }),
    };
    return parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  }

  it('compares new and existing header requirements from the handler’s side', async () => {
    const absent = await parse({});
    const may = await parse({ [name]: optional });
    const must = await parse({ [name]: required });
    for (const before of [absent, may]) {
      expect(diffSpecs(before, must).changes).toMatchObject([
        {
          kind: kind + '-modified',
          responsesChanged: true,
          requestBodyChanged: false,
          details: 'accepted response 200 header x-receipt-id changed',
          classification: 'breaking',
        },
      ]);
    }
    expect(diffSpecs(absent, may).summary.additive).toBe(1);
    expect(diffSpecs(must, may).summary.additive).toBe(1);
    for (const before of [must, may]) {
      expect(diffSpecs(before, absent).changes).toMatchObject([
        { kind: kind + '-modified', responsesChanged: true, classification: 'additive' },
      ]);
    }
  });

  it('follows header references and detects a narrower schema', async () => {
    const headers = { [name]: { $ref: '#/components/headers/Receipt' } };
    const unrestricted = await parse(headers, optional);
    const short = await parse(headers, { schema: { ...string, maxLength: 8 } });
    expect(diffSpecs(unrestricted, short).summary.breaking).toBe(1);
    expect(diffSpecs(short, unrestricted).summary.additive).toBe(1);
    expect(diffSpecs(await parse({}), await parse(headers, required)).summary.breaking).toBe(1);
  });

  it('folds header names and leaves Content-Type to the content map', async () => {
    const before = await parse({ [name]: optional });
    const after = await parse({ [name.toLowerCase()]: optional, 'Content-Type': required });
    expect(diffSpecs(before, after).changes).toEqual([]);
  });
});
