import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const color = { $ref: '#/components/schemas/Color' };
const size = { $ref: '#/components/schemas/Size' };
const string = { type: 'string' };
const nil = { type: 'null' };

async function pets(properties: object, values = ['black', 'white']) {
  const schema = { type: 'object', required: Object.keys(properties), properties };
  const content = { 'application/json': { schema } };
  const post = {
    operationId: 'createPet',
    requestBody: { content },
    responses: { 200: { description: 'OK', content } },
  };
  const schemas = { Color: { ...string, enum: values }, Size: { ...string, enum: ['s', 'm'] } };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it('can isolate two opened enums without turning a component into its own union (#1017)', async () => {
  const closed = await pets({ color, size: { oneOf: [size, nil] } });
  const open = await pets({ color: { anyOf: [color, string] }, size: { anyOf: [size, string, nil] } });
  for (const [a, b] of [
    [closed, open],
    [open, closed],
  ]) {
    const report = diffWire(a, b, true);
    expect(new Set(report.changes.map((entry) => entry.kind))).toEqual(
      new Set(diffWire(a, b).changes.map((entry) => entry.kind)),
    );
    for (const change of report.changes) {
      expect(change.newPointer ?? change.oldPointer).toContain('/properties/size/');
    }
  }
});

it('keeps union membership at the use site and independent changes at their component', async () => {
  const closed = await pets({ color, tag: string });
  const changed = await pets({ color: { anyOf: [color, { type: 'integer' }] }, tag: string }, [
    'black',
    'white',
    'grey',
  ]);
  const changes = diffWire(closed, changed, true).changes.filter((entry) => entry.kind === 'response-body-changed');
  expect(changes).toMatchObject([
    { keyword: 'enum', newPointer: '/components/schemas/Color/enum', classification: 'breaking' },
    {
      keyword: 'anyOf',
      newPointer: '/paths/~1pets/post/responses/200/content/application~1json/schema/properties/color/anyOf',
      classification: 'breaking',
    },
  ]);
});
