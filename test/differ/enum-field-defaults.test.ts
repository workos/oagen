import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });

async function parse(value: string | undefined, side: 'request' | 'response' = 'request') {
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      size: ref('Size'),
      alias: ref('Alias'),
      nullable: { anyOf: [ref('Size'), { type: 'null' }] },
      explicitlyNull: { anyOf: [ref('Size'), { type: 'null' }], default: null },
      overridden: { ...ref('Size'), default: 'large' },
      fromAlias: ref('DefaultAlias'),
      inline: { type: 'string', enum: ['small', 'large'], default: value },
    },
    required: ['name'],
  };
  const content = { 'application/json': { schema } };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          ...(side === 'request' && { requestBody: { content } }),
          responses: { '201': { description: 'ok', ...(side === 'response' && { content }) } },
        },
      },
    },
    components: {
      schemas: {
        Size: { type: 'string', enum: ['small', 'large'], default: value },
        Alias: ref('Size'),
        DefaultAlias: { ...ref('Size'), default: 'small' },
      },
    },
  };
  const dir = await mkdtemp(join(tmpdir(), 'oagen-985-'));
  try {
    const file = join(dir, 'spec.json');
    await writeFile(file, JSON.stringify(doc));
    return await parseSpec(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it.each(['request', 'response'] as const)('compares the effective enum default of a %s field (#985)', async (side) => {
  const classification = side === 'request' ? 'breaking' : 'additive';
  const before = await parse('small', side);
  const after = await parse('large', side);
  const changes = ['size', 'alias', 'nullable', 'inline'].map((fieldName) => ({
    kind: 'field-default-changed',
    fieldName,
    classification,
    oldDefault: 'small',
    newDefault: 'large',
  }));
  const report = diffSpecs(before, after);
  expect(report.changes).toMatchObject([{ kind: 'model-modified', classification, fieldChanges: changes }]);
  expect(report.behaviorChanges).toMatchObject(side === 'request' ? changes : []);
});

it('detects adding and removing the component default without overriding the field or alias', async () => {
  const none = await parse(undefined);
  const some = await parse('small');
  for (const [before, after] of [
    [none, some],
    [some, none],
  ]) {
    const changes = diffSpecs(before, after).behaviorChanges;
    expect(changes).toMatchObject(['size', 'alias', 'nullable', 'inline'].map((fieldName) => ({ fieldName })));
  }
});
