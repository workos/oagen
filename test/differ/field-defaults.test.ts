import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffFields } from '../../src/differ/models.js';
import type { Model } from '../../src/ir/types.js';
import { baseSpec } from './approvals-matrix.js';

function documentWithSize(size: number, site: 'request' | 'response') {
  const schema = {
    type: 'object',
    properties: { name: { type: 'string' }, size: { type: 'integer', default: size } },
    required: ['name'],
  };
  const content = { 'application/json': { schema } };
  return {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          ...(site === 'request' && { requestBody: { content } }),
          responses: { '201': { description: 'Created', ...(site === 'response' && { content }) } },
        },
      },
    },
  };
}

const fields = (value: unknown): Pick<Model, 'fields'> => ({
  fields: [{ name: 'option', type: { kind: 'primitive', type: 'unknown' }, required: false, default: value }],
});

describe('field defaults (#943)', () => {
  it.each([
    ['request', 'CreatePetRequest', 'breaking', 2],
    ['response', 'CreatePetResponse', 'additive', 1],
  ] as const)('reports the default on the %s body of createPet', async (site, name, classification, exitCode) => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-943-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const files = { old: join(dir, 'old.json'), new: join(dir, 'new.json') };
      await writeFile(files.old, JSON.stringify(documentWithSize(10, site)));
      await writeFile(files.new, JSON.stringify(documentWithSize(20, site)));
      await expect(diffCommand(files)).rejects.toMatchObject({ exitCode });
      const report = JSON.parse(log.mock.calls[0][0]);
      const change = {
        kind: 'field-default-changed',
        fieldName: 'size',
        classification,
        oldDefault: '10',
        newDefault: '20',
      };
      expect(report.changes).toMatchObject([
        { kind: 'model-modified', name, classification, fieldChanges: [{ ...change, details: 'default 10 → 20' }] },
      ]);
      expect(report.behaviorChanges).toEqual(site === 'request' ? [{ ...change, modelName: name }] : []);
      expect(report.summary).toMatchObject({ modified: 1, behaviorChanges: site === 'request' ? 1 : 0 });
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [undefined, null, null, 'null'],
    [undefined, '<unset>', null, '"<unset>"'],
    [false, undefined, 'false', null],
    [0, false, '0', 'false'],
    [10, '10', '10', '"10"'],
    [[1, 2], [2, 1], '[1,2]', '[2,1]'],
  ] as const)('distinguishes %j from %j on a shared model', (before, after, oldDefault, newDefault) => {
    expect(diffFields(fields(before), fields(after), 'both')).toEqual([
      {
        kind: 'field-default-changed',
        classification: 'breaking',
        fieldName: 'option',
        oldDefault,
        newDefault,
        details: `default ${oldDefault ?? '<unset>'} → ${newDefault ?? '<unset>'}`,
      },
    ]);
  });

  it('treats signed zero as one JSON number at any depth', () => {
    expect(diffFields(fields(-0), fields(0), 'request')).toEqual([]);
    expect(diffFields(fields({ sizes: [0] }), fields({ sizes: [-0] }), 'request')).toEqual([]);
  });

  it('ignores object key order and reports a nested value change even without a direction index', () => {
    const old = fields({ settings: { a: 1, b: 2 } });
    expect(diffFields(old, fields({ settings: { b: 2, a: 1 } }))).toEqual([]);
    expect(diffFields(old, fields({ settings: { a: 2, b: 2 } }))).toMatchObject([
      {
        kind: 'field-default-changed',
        classification: 'breaking',
        oldDefault: '{"settings":{"a":1,"b":2}}',
        newDefault: '{"settings":{"a":2,"b":2}}',
      },
    ]);
  });

  it('treats a list envelope as response-only', () => {
    const after = baseSpec();
    const list = after.services[0].operations.find((op) => op.name === 'listPets')!;
    list.pagination!.envelopeFields!.find((field) => field.name === 'total')!.default = 0;
    const report = diffSpecs(baseSpec(), after);
    expect(report.changes).toMatchObject([
      {
        kind: 'operation-modified',
        classification: 'additive',
        envelopeFieldChanges: [
          {
            kind: 'field-default-changed',
            fieldName: 'total',
            classification: 'additive',
            oldDefault: null,
            newDefault: '0',
          },
        ],
      },
    ]);
    expect(report.behaviorChanges).toEqual([]);
  });

  it('compares operation and webhook parameter defaults by the same rules', () => {
    const before = baseSpec();
    const after = baseSpec();
    const limit = (spec: typeof before) =>
      spec.services[0].operations.find((op) => op.name === 'listPets')!.queryParams[0];
    limit(after).default = '10';
    before.webhooks![0].queryParams[0].default = { a: 1, b: 2 };
    after.webhooks![0].queryParams[0].default = { b: 2, a: 1 };
    expect(diffSpecs(before, after).changes).toMatchObject([
      {
        kind: 'operation-modified',
        paramChanges: [{ kind: 'param-default-changed', paramName: 'limit', oldDefault: '10', newDefault: '"10"' }],
      },
    ]);
  });

  it('approves a default change separately from making the same field required', () => {
    const after = baseSpec();
    const field = after.models.find((model) => model.name === 'NewPet')!.fields.find((f) => f.name === 'tag')!;
    field.default = 'small';
    const run = () =>
      diffSpecs(baseSpec(), after, {
        allow: [
          {
            kind: 'model-modified',
            name: 'NewPet',
            fieldChanges: [{ kind: 'field-default-changed', fieldName: 'tag' }],
            reason: 'The server already used this default.',
          },
        ],
      });
    expect(run().summary.approvedBreaking).toBe(1);
    field.required = true;
    expect(run().summary.unapprovedBreaking).toBe(1);
  });
});

it('compares reordered default objects with signed zeros by their JSON value', () => {
  const before = { a: 1, sizes: [-0] };
  const after = { sizes: [0], a: 1 };
  expect(diffFields(fields(before), fields(after), 'request')).toEqual([]);
  expect(diffFields(fields(before), fields({ ...after, a: 2 }), 'request')).toMatchObject([
    { kind: 'field-default-changed', classification: 'breaking' },
  ]);
});
