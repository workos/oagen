/**
 * Issue #1065: a nullable integer, number or boolean enum opened with `anyOf`
 * (the enum, its primitive type, and null) is the same set of documented
 * members, so the rewrite is no change. Before the fix only nullable
 * string enums were read this way (#1049).
 */
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const level = { $ref: '#/components/schemas/Level' };

async function pets(property: object, component: object, openapi = '3.1.0') {
  const schema = { type: 'object', required: ['level'], properties: { level: property } };
  const content = { 'application/json': { schema } };
  const post = {
    operationId: 'createPet',
    requestBody: { content },
    responses: { 200: { description: 'OK', content } },
  };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas: { Level: component } },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
    transformSpec: () => doc,
  });
  return { doc, spec };
}

describe('nullable integer and number enums opened with anyOf (#1065)', () => {
  const integer = { type: 'integer', enum: [1, 2] };
  const number = { type: 'number', enum: [0.5, 1.5] };
  const boolean = { type: 'boolean', enum: [true, false] };
  it.each([
    [
      '3.1.0',
      'integer enum with a separate null',
      { anyOf: [level, { type: 'null' }] },
      { anyOf: [level, { type: 'integer' }, { type: 'null' }] },
      integer,
    ],
    [
      '3.1.0',
      'number enum with a separate null',
      { anyOf: [level, { type: 'null' }] },
      { anyOf: [level, { type: 'number' }, { type: 'null' }] },
      number,
    ],
    [
      '3.1.0',
      'boolean enum with a separate null',
      { anyOf: [level, { type: 'null' }] },
      { anyOf: [level, { type: 'boolean' }, { type: 'null' }] },
      boolean,
    ],
    [
      '3.1.0',
      'type list with null in the enum',
      { type: ['integer', 'null'], enum: [1, 2, null] },
      { anyOf: [level, { type: 'integer' }, { type: 'null' }] },
      integer,
    ],
    [
      '3.0.3',
      'allOf with nullable',
      { allOf: [level], nullable: true },
      { anyOf: [level, { type: 'integer' }], nullable: true },
      integer,
    ],
    [
      '3.0.3',
      'anyOf with nullable',
      { anyOf: [level], nullable: true },
      { anyOf: [level, { type: 'number' }], nullable: true },
      number,
    ],
  ] as const)(
    'OpenAPI %s: %s reports no change in either direction',
    async (openapi, _name, before, after, component) => {
      const closed = await pets(before, component, openapi);
      const opened = await pets(after, component, openapi);
      for (const [a, b] of [
        [closed, opened],
        [opened, closed],
      ]) {
        expect(diffWire(a, b, true).changes).toEqual([]);
        expect(diffWire(a, b, false).changes).toEqual([]);
      }
    },
  );
});
