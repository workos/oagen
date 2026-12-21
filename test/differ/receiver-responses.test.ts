import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { expandDocUrls } from '../../src/utils/expand-doc-urls.js';

const boolean = { type: 'boolean' };
const string = { type: 'string' };
const ack = (required: boolean, received: unknown = boolean) => ({
  type: 'object',
  properties: { received },
  required: required ? ['received'] : [],
});
const content = (schema: unknown, media = 'application/json') => ({ content: { [media]: { schema } } });

describe.each(['webhook', 'callback'])('%s receiver responses (#947)', (kind) => {
  async function parseReplies(responses: Record<string, unknown>, components: Record<string, unknown> = {}) {
    const post = { requestBody: content({ type: 'object', properties: { id: string } }), responses };
    const doc = {
      openapi: kind === 'callback' ? '3.0.3' : '3.1.0',
      info: { title: 'Pets', version: '1' },
      ...(kind === 'webhook'
        ? { paths: {}, webhooks: { petAdopted: { post } } }
        : {
            paths: {
              '/pets': {
                post: {
                  operationId: 'createPet',
                  callbacks: { adopted: { '{$request.body#/callbackUrl}': { post } } },
                  responses: { 201: { description: 'ok' } },
                },
              },
            },
          }),
      components,
    };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
    return expandDocUrls(spec, 'https://example.com');
  }

  function parseAck(schema: unknown, media?: string) {
    return parseReplies(
      { 200: { $ref: '#/components/responses/Ack' } },
      { responses: { Ack: { description: 'Received', ...content(schema, media) } } },
    );
  }

  it('judges required fields from the receiver’s side', async () => {
    const optional = await parseAck(ack(false));
    const required = await parseAck(ack(true));
    expect(diffSpecs(optional, required).changes).toContainEqual(
      expect.objectContaining({
        kind: kind + '-modified',
        responsesChanged: true,
        requestBodyChanged: false,
        details: 'accepted response 200 body changed',
        classification: 'breaking',
      }),
    );
    expect(diffSpecs(required, optional).changes).toContainEqual(
      expect.objectContaining({
        kind: kind + '-modified',
        responsesChanged: true,
        classification: 'additive',
      }),
    );
  });

  it('judges field visibility as a response even though the handler writes it', async () => {
    const hidden = await parseAck(ack(true, { ...boolean, writeOnly: true }));
    const required = await parseAck(ack(true, boolean));
    const readOnly = await parseAck(ack(true, { ...boolean, readOnly: true }));
    expect(diffSpecs(hidden, required).summary.breaking).toBe(1);
    expect(diffSpecs(required, hidden).summary.additive).toBe(1);
    expect(diffSpecs(required, readOnly).changes).toEqual([]);
  });
  it('retains all patterns across allOf members without depending on their order', async () => {
    const prefix = { type: 'string', pattern: '^a' };
    const extra = { type: 'string', pattern: '^ab' };
    const before = await parseAck(prefix);
    const after = await parseAck({ allOf: [extra, prefix] });
    const swapped = await parseAck({ allOf: [prefix, extra] });
    expect(diffSpecs(before, after).summary.breaking).toBe(1);
    expect(diffSpecs(after, before).summary.additive).toBe(1);
    expect(diffSpecs(after, swapped).changes).toEqual([]);
  });
  it('flags a field type or media type that excludes the old reply', async () => {
    const base = await parseAck(ack(true));
    expect(diffSpecs(base, await parseAck(ack(true, string))).summary.breaking).toBe(1);
    expect(diffSpecs(base, await parseAck(ack(true), 'application/xml')).summary.breaking).toBe(1);
  });

  it('accepts a wider reply and a dropped optional field', async () => {
    const base = await parseAck(ack(false));
    const wider = await parseAck(ack(false, { anyOf: [boolean, string] }));
    expect(diffSpecs(base, wider).summary.additive).toBe(1);
    expect(diffSpecs(wider, base).summary.breaking).toBe(1);
    expect(diffSpecs(base, await parseAck({ type: 'object' })).summary.additive).toBe(1);
    expect(diffSpecs(base, await parseAck(ack(false))).changes).toEqual([]);
  });

  it('resolves a schema reference under a secondary media type and reports its status', async () => {
    const reply = (schema: unknown) =>
      parseReplies(
        {
          200: { description: 'Received', ...content(ack(false)) },
          202: {
            description: 'Pending',
            content: {
              'application/json': { schema: ack(false) },
              'text/plain': { schema: { $ref: '#/components/schemas/Receipt' } },
            },
          },
        },
        { schemas: { Receipt: schema } },
      );
    const before = await reply(string);
    const after = await reply({ type: 'string', maxLength: 10 });
    expect(diffSpecs(before, after).changes).toContainEqual(
      expect.objectContaining({
        kind: kind + '-modified',
        classification: 'breaking',
        responsesChanged: true,
        details: 'accepted response 202 body changed',
      }),
    );
  });

  it('distinguishes an added representation from losing the last accepted reply body', async () => {
    const empty = await parseReplies({ 200: { description: 'OK' } });
    const json = await parseAck(ack(false));
    const more = await parseReplies({
      200: { description: 'OK', content: { ...content(ack(false)).content, 'text/plain': { schema: string } } },
    });
    expect(diffSpecs(json, more).summary.additive).toBe(1);
    expect(diffSpecs(more, json).summary.breaking).toBe(1);
    expect(diffSpecs(json, empty).summary.breaking).toBe(1);
    expect(diffSpecs(empty, json).summary.additive).toBe(1);
  });
});
