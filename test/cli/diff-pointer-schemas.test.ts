import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import type { DiffReport } from '../../src/differ/types.js';

const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });
const label = (after: boolean) => ({ type: 'string', ...(after && { format: 'email' }) });

async function changes(schemas: (after: boolean) => Record<string, unknown>, openapi = '3.1.0') {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-source-schemas-'));
  const write = (after: boolean) => {
    const file = join(dir, after ? 'after.json' : 'before.json');
    writeFileSync(
      file,
      JSON.stringify({
        openapi,
        info: { title: 'Pets', version: '1' },
        paths: {},
        components: { schemas: schemas(after) },
      }),
    );
    return file;
  };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect(diffCommand({ old: write(false), new: write(true), sourcePointers: true })).rejects.toMatchObject({
      exitCode: expect.any(Number),
    });
    return (JSON.parse(log.mock.calls[0][0]) as DiffReport).changes;
  } finally {
    log.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('SDK diff pointers use the parser’s schema decisions (#941)', () => {
  it.each([
    { type: 'null' },
    { type: ['null'] },
    { const: null },
    { enum: [null] },
    { enum: [null, null] },
    { $ref: '#/components/schemas/Nothing' },
  ])('retains the raw index after null variant %j', async (nil) => {
    const result = await changes((after) => ({
      Nothing: { const: null },
      Choice: { oneOf: [nil, { type: 'string', maxLength: after ? 20 : 10 }, { type: 'integer' }] },
    }));
    const pointer = '/components/schemas/Choice/oneOf/1';
    expect(result).toMatchObject([
      { kind: 'model-modified', variantChanges: [{ oldPointer: pointer, newPointer: pointer }] },
    ]);
  });

  it('keeps 3.1 schema declarations alongside an annotation reference, including nested models', async () => {
    const result = await changes((after) => ({
      Note: { description: 'Shared text' },
      Pet: {
        $ref: '#/components/schemas/Note',
        ...object({ name: label(after), owner: object({ name: label(after) }) }),
      },
    }));
    const pet = '/components/schemas/Pet';
    for (const pointer of [pet, pet + '/properties/owner']) {
      expect(result.find((c) => c.oldPointer === pointer)).toMatchObject({
        newPointer: pointer,
        fieldChanges: [{ oldPointer: pointer + '/properties/name', newPointer: pointer + '/properties/name' }],
      });
    }
  });

  it('distinguishes catch-all values from a property named additionalProperties', async () => {
    const result = await changes((after) => ({
      Pet: {
        ...object({ additionalProperties: { type: 'string' } }),
        additionalProperties: object({ name: label(after) }),
      },
    }));
    const value = '/components/schemas/Pet/additionalProperties';
    expect(result).toMatchObject([
      {
        oldPointer: value,
        newPointer: value,
        fieldChanges: [{ oldPointer: value + '/properties/name', newPointer: value + '/properties/name' }],
      },
    ]);
  });

  it('links the catch-all field itself when a same-named property exists', async () => {
    const result = await changes((after) => ({
      Pet: {
        ...object({ additionalProperties: { type: 'string' } }),
        additionalProperties: { type: after ? 'integer' : 'string' },
      },
    }));
    const keyword = '/components/schemas/Pet/additionalProperties';
    expect(result).toMatchObject([
      { fieldChanges: [{ fieldName: 'additionalProperties', oldPointer: keyword, newPointer: keyword }] },
    ]);
  });

  it('links a declared additionalProperties property when the keyword is absent', async () => {
    const result = await changes((after) => ({ Pet: object({ additionalProperties: label(after) }) }));
    const property = '/components/schemas/Pet/properties/additionalProperties';
    expect(result).toMatchObject([{ fieldChanges: [{ oldPointer: property, newPointer: property }] }]);
  });

  it('selects the matching declaration independently on each side of a field change', async () => {
    const result = await changes((after) => ({
      Pet: {
        ...object({ additionalProperties: { type: 'string' } }),
        ...(after && { additionalProperties: { type: 'integer' } }),
      },
    }));
    expect(result).toMatchObject([
      {
        fieldChanges: expect.arrayContaining([
          expect.objectContaining({
            kind: 'field-type-changed',
            oldPointer: '/components/schemas/Pet/properties/additionalProperties',
            newPointer: '/components/schemas/Pet/additionalProperties',
          }),
        ]),
      },
    ]);
  });

  it('follows 3.0 references when their siblings are ignored', async () => {
    const result = await changes(
      (after) => ({
        Base: object({ name: label(after) }),
        Pet: { $ref: '#/components/schemas/Base', ...object({ name: label(false) }) },
      }),
      '3.0.3',
    );
    expect(result.find((c) => 'name' in c && c.name === 'Pet')).toMatchObject({
      fieldChanges: [{ newPointer: '/components/schemas/Base/properties/name' }],
    });
  });

  it.each([false, true])('indexes unreferenced array items with an item name collision of %s', async (collision) => {
    const result = await changes((after) => ({
      ...(collision && { PetsItem: object({ id: { type: 'integer' } }) }),
      Pets: { type: 'array', items: object({ name: label(after) }) },
      Statuses: { type: 'array', items: { enum: after ? ['ok', 'failed', 'waiting'] : ['ok', 'failed'] } },
    }));
    const item = '/components/schemas/Pets/items';
    expect(result.find((c) => c.kind === 'model-modified')).toMatchObject({
      oldPointer: item,
      newPointer: item,
      fieldChanges: [{ oldPointer: item + '/properties/name', newPointer: item + '/properties/name' }],
    });
    expect(result.find((c) => c.kind === 'enum-modified')).toMatchObject({
      valueChanges: [{ newPointer: '/components/schemas/Statuses/items/enum/2' }],
    });
  });

  it('finds array item declarations under allOf and nullable wrappers', async () => {
    const result = await changes((after) => ({
      Pets: { anyOf: [{ const: null }, { allOf: [{ type: 'array', items: object({ name: label(after) }) }] }] },
    }));
    const item = '/components/schemas/Pets/anyOf/1/allOf/0/items';
    expect(result).toMatchObject([
      { oldPointer: item, newPointer: item, fieldChanges: [{ newPointer: item + '/properties/name' }] },
    ]);
  });
});
