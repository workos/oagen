import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';

const dir = mkdtempSync(join(tmpdir(), 'oagen-950-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let serial = 0;
function write(responses: unknown, components = {}) {
  const path = join(dir, `${serial++}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1' },
      paths: { '/pets': { post: { operationId: 'createPet', responses } } },
      components,
    }),
  );
  return path;
}

const string = { type: 'string' };
const integer = { type: 'integer' };
const pet = { type: 'object', properties: { id: string, name: string }, required: ['id', 'name'] };
const withoutName = { type: 'object', properties: { id: string }, required: ['id'] };
const response = (content: unknown) => ({ description: 'Created', content });
const file = (media: string, schema: unknown) => write({ 201: response({ [media]: { schema } }) });

describe('schemas of string and binary response bodies (#950)', () => {
  it.each([
    ['application/xml', pet, withoutName],
    ['text/plain', string, integer],
  ] as const)('exits 2 for a breaking %s change without changing the SDK type', async (media, before, after) => {
    const old = file(media, before);
    const next = file(media, after);
    for (const path of [old, next]) {
      const spec = await parseSpec(path);
      expect(spec.models).toEqual([]);
      const op = spec.services[0].operations[0];
      expect(op.response).toEqual({ kind: 'primitive', type: 'string' });
      expect(op.responseContents?.[0].type).toBe(op.response);
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(diffCommand({ old, new: next, docUrl: 'https://example.com' })).rejects.toMatchObject({
        exitCode: 2,
      });
      expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
        changes: [
          {
            kind: 'operation-modified',
            classification: 'breaking',
            responseChanged: false,
            responseContentTypesChanged: true,
            responseContentTypeChanges: [{ statusCode: 201, retyped: [media], classification: 'breaking' }],
          },
        ],
      });
    } finally {
      log.mockRestore();
    }
  });

  it.each(['text/html', 'TEXT/XML; charset=utf-8', 'application/pdf', 'application/octet-stream'])(
    'compares nested fields in a secondary %s body at each status',
    async (media) => {
      const parse = (items: unknown) => {
        const entry = response({
          'application/json': { schema: string },
          [media]: { schema: { type: 'array', items } },
        });
        return parseSpec(write({ 200: entry, 201: entry, 302: entry, 404: entry, default: entry, '4XX': entry }));
      };
      const before = await parse({ ...pet, required: ['id'] });
      const after = await parse(withoutName);
      const entries = [
        { statusCode: 200 },
        { statusCode: 201 },
        { statusCode: 302 },
        { statusCode: 404 },
        { fallback: 'default' },
        { fallback: '4XX' },
      ];
      for (const [old, next, classification] of [
        [before, after, 'breaking'],
        [after, before, 'additive'],
      ] as const) {
        expect(diffSpecs(old, next).changes).toMatchObject([
          {
            classification,
            responseContentTypeChanges: entries.map((location) => ({ ...location, retyped: [media], classification })),
          },
        ]);
      }
    },
  );

  it('reads a schema reference under a referenced response', async () => {
    const parse = (type: unknown) =>
      parseSpec(
        write(
          { 201: { $ref: '#/components/responses/Created' } },
          {
            responses: { Created: response({ 'application/xml': { schema: { $ref: '#/components/schemas/Value' } } }) },
            schemas: { Value: type },
          },
        ),
      );
    expect(diffSpecs(await parse(string), await parse(integer)).changes).toContainEqual(
      expect.objectContaining({
        kind: 'operation-modified',
        responseContentTypeChanges: [
          expect.objectContaining({ retyped: ['application/xml'], classification: 'breaking' }),
        ],
      }),
    );
  });

  it('compares a declared schema with an unrestricted body', async () => {
    const old = await parseSpec(file('text/plain', string));
    const next = await parseSpec(file('text/plain', undefined));
    expect(diffSpecs(old, next).changes).toMatchObject([{ classification: 'breaking' }]);
    expect(diffSpecs(next, old).changes).toMatchObject([{ classification: 'additive' }]);
  });

  it('ignores documentation, extensions, property order and media type spelling', async () => {
    const old = await parseSpec(file('application/xml', pet));
    const next = await parseSpec(
      file('Application/XML; charset=utf-8', {
        type: 'object',
        title: 'Pet',
        'x-version': 1,
        required: ['name', 'id'],
        properties: { name: { ...string, example: 'Rex' }, id: { ...string, description: 'Tag' } },
      }),
    );
    expect(diffSpecs(old, next).changes).toEqual([]);
  });

  it('pairs respelled versions of one media type by declared schema', async () => {
    const parse = (v: number, a: unknown, b: unknown) =>
      parseSpec(
        write({
          201: response({
            [`text/plain; version=${v}`]: { schema: a },
            [`text/plain; version=${v + 1}`]: { schema: b },
          }),
        }),
      );
    const old = await parse(1, string, integer);
    const next = await parse(3, integer, string);
    expect(diffSpecs(old, next).changes).toMatchObject([
      {
        classification: 'additive',
        responseContentTypeChanges: [
          {
            retyped: [],
            reparameterized: [
              { from: 'text/plain; version=2', to: 'text/plain; version=3' },
              { from: 'text/plain; version=1', to: 'text/plain; version=4' },
            ],
          },
        ],
      },
    ]);
  });
});
