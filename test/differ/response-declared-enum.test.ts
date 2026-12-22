import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';

describe.each([
  'application/xml',
  'text/plain',
  'text/html',
  'text/xml',
  'application/pdf',
  'application/octet-stream',
])('closed enum in a %s response (#986)', (media) => {
  function parse(values: string[], inline = false) {
    const Kind = { type: 'string', enum: values };
    const kind = inline ? Kind : { $ref: '#/components/schemas/Kind' };
    const schema = { type: 'object', properties: { kind }, required: ['kind'] };
    const responses = { 201: { description: 'Created', content: { [media]: { schema } } } };
    const doc = {
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1' },
      paths: { '/pets': { post: { operationId: 'createPet', responses } } },
      components: { schemas: inline ? {} : { Kind } },
    };
    return parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  }

  it('checks new values on the declaration whether inline or referenced', async () => {
    for (const inline of [true, false]) {
      const old = await parse(['cat'], inline);
      const next = await parse(['cat', 'dog'], inline);
      const report = diffSpecs(old, next);
      expect(report.changes).toContainEqual(
        expect.objectContaining({
          kind: 'operation-modified',
          classification: 'breaking',
          responseContentTypeChanges: [expect.objectContaining({ statusCode: 201, retyped: [media] })],
        }),
      );
      if (!inline) {
        expect(report.changes).toContainEqual(
          expect.objectContaining({
            kind: 'enum-modified',
            name: 'Kind',
            classification: 'additive',
          }),
        );
        expect(diffSpecs(next, old).changes).toMatchObject([
          { kind: 'enum-modified', name: 'Kind', classification: 'breaking' },
        ]);
      }
    }
  });
});
