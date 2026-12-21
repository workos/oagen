import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { buildDirectionIndex } from '../../src/differ/direction.js';
import { collectModelRefs, mapTypeRef, renameTypeRefModels, type ApiSpec } from '../../src/ir/types.js';
import { createExampleBuilder } from '../../src/snippets/example-builder.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const str = { kind: 'primitive', type: 'string' };
const int = { kind: 'primitive', type: 'integer' };
const unknown = { kind: 'primitive', type: 'unknown' };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });
const tuple = (prefixItems: unknown[], items?: unknown) => ({ type: 'array', prefixItems, items });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const operation = (spec: ApiSpec) => spec.services[0].operations[0];
const pet = (pair: unknown) => ({ ...object({ id: string, pair }), required: ['id'] });

async function parse(
  side: 'request' | 'response',
  schema: unknown,
  schemas: Record<string, unknown> = {},
  cursor = false,
) {
  const post = {
    operationId: 'createPet',
    ...(cursor && { parameters: [{ in: 'query', name: 'cursor', schema: string }] }),
    ...(side === 'request' && { requestBody: json(schema) }),
    responses: { '201': { description: 'ok', ...json(side === 'response' ? schema : string) } },
  };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas },
  };
  const dir = await mkdtemp(join(tmpdir(), 'oagen-tuple-'));
  try {
    const file = join(dir, 'spec.json');
    await writeFile(file, JSON.stringify(doc));
    return await parseSpec(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('#944 tuple positions', () => {
  it.each([
    [undefined, unknown],
    [true, unknown],
    [{}, unknown],
    [false, unknown],
    [string, str],
  ])('keeps the positions with items %j', async (items, tail) => {
    const spec = await parse('response', pet(tuple([string, integer], items)));
    const field = spec.models[0].fields.find((f) => f.name === 'pair')!;
    expect(field.type).toEqual({
      kind: 'array',
      items: tail,
      prefixItems: [str, int],
      ...(items === false && { closed: true }),
    });
    expect(createExampleBuilder(spec).forField(field)).toEqual(['string_example', 1]);
  });

  it('keeps positions of a component, including models, enums, pointers and nested tuples', async () => {
    const spec = await parse('request', ref('Pair'), {
      Pet: object({ name: string }),
      Pair: tuple(
        [
          ref('Pet'),
          object({ tag: string }),
          tuple([ref('Pair/prefixItems/1'), ref('Pair/prefixItems/1/properties/tag')], false),
          { enum: ['cat', 'dog'] },
        ],
        integer,
      ),
    });
    const body = operation(spec).requestBody!;
    const inline = spec.models.find((m) => m.fields.some((f) => f.name === 'tag'))!;
    const tag = { kind: 'model', name: inline.name };
    expect(body).toMatchObject({
      kind: 'array',
      items: int,
      prefixItems: [
        { kind: 'model', name: 'Pet' },
        tag,
        { kind: 'array', items: unknown, closed: true, prefixItems: [tag, str] },
        { kind: 'enum', name: spec.enums[0].name },
      ],
    });
    expect(collectModelRefs(body)).toContain('Pet');
    expect(buildDirectionIndex(spec).get('Pet')).toBe('request');
    expect(renameTypeRefModels(body, new Map([[inline.name, 'Tag']]))).toBe(true);
    const label = mapTypeRef<string>(body, {
      model: (m) => m.name,
      enum: () => 'enum',
      primitive: (p) => p.type,
      array: (a, tail, positions = []) => JSON.stringify(a.closed ? positions : [...positions, tail]),
      literal: () => '',
      nullable: () => '',
      map: () => '',
      union: () => '',
    });
    expect(JSON.parse(label)).toEqual(['Pet', 'Tag', '["Tag","string"]', 'enum', 'integer']);
  });

  it('materializes separate inline models for each position and the tail of a response', async () => {
    const spec = await parse('response', tuple([object({ a: string }), object({ b: integer })], object({ c: string })));
    const names = collectModelRefs(operation(spec).response);
    expect(names.map((name) => spec.models.find((m) => m.name === name)?.fields[0].name)).toEqual(['a', 'b', 'c']);
  });

  it('keeps a tuple beside pagination metadata on its model, including through a reference', async () => {
    const pair = tuple([string, integer]);
    for (const data of [pair, ref('Pair')]) {
      const spec = await parse('response', object({ data, has_more: { type: 'boolean' } }), { Pair: pair });
      expect(operation(spec).response.kind).toBe('model');
      expect(spec.models[0].fields.find((f) => f.name === 'data')?.type).toEqual({
        kind: 'array',
        prefixItems: [str, int],
        items: unknown,
      });
    }
  });

  it('uses the same names when a sibling claims the first position and resolves a closed tail', async () => {
    const spec = await parse(
      'response',
      object({
        pair: tuple([object({ a: string })], ref('Never')),
        pair_item_1: object({ b: integer }),
      }),
      { Never: false },
    );
    const pair = spec.models
      .find((m) => m.fields.some((f) => f.name === 'pair'))!
      .fields.find((f) => f.name === 'pair')!;
    expect(pair.type).toMatchObject({ kind: 'array', closed: true });
    const [name] = collectModelRefs(pair.type);
    expect(spec.models.find((m) => m.name === name)?.fields[0].name).toBe('a');
    expect(spec.models.some((m) => m.fields[0].name === 'b')).toBe(true);
  });

  it('reports a changed position even with identical tails, and compares nested limits by index', async () => {
    const before = await parse('request', pet(tuple([string, tuple([integer])], string)));
    const retyped = await parse('request', pet(tuple([string, tuple([string])], string)));
    const bounded = await parse('request', pet(tuple([string, tuple([{ ...integer, minimum: 2 }])], string)));
    expect(diffSpecs(before, retyped).changes).toMatchObject([
      {
        kind: 'model-modified',
        fieldChanges: [{ kind: 'field-type-changed', fieldName: 'pair', classification: 'breaking' }],
      },
    ]);
    expect(diffSpecs(before, bounded).changes).toMatchObject([
      {
        kind: 'model-modified',
        fieldChanges: [
          {
            kind: 'field-constraints-changed',
            classification: 'breaking',
            details: expect.stringContaining('prefixItems[1].prefixItems[0].minimum'),
          },
        ],
      },
    ]);
  });

  it.each(['request', 'response'] as const)('compares %s tuple fields in order, by side', async (side) => {
    const first = await parse(side, pet(tuple([string], false)));
    const pair = await parse(side, pet(tuple([string, integer], false)));
    const open = await parse(side, pet(tuple([string, integer])));
    const longer = await parse(side, pet(tuple([string, integer, integer])));
    const changed = await parse(side, pet(tuple([string, string])));
    const reversed = await parse(side, pet(tuple([integer, string])));
    const before = side === 'request' ? 'breaking' : 'additive';
    const after = side === 'request' ? 'additive' : 'breaking';
    const check = (a: ApiSpec, b: ApiSpec, classification: string) => {
      expect(diffSpecs(a, b).changes).toMatchObject([
        {
          kind: 'model-modified',
          classification,
          fieldChanges: [{ kind: 'field-type-changed', fieldName: 'pair', classification }],
        },
      ]);
    };
    check(pair, first, before);
    check(first, pair, after);
    check(open, pair, before);
    check(pair, open, after);
    check(open, longer, 'breaking');
    check(longer, open, 'breaking');
    check(open, changed, 'breaking');
    check(open, reversed, 'breaking');
    expect(diffSpecs(open, await parse(side, pet(tuple([string, integer], true)))).changes).toEqual([]);
  });

  it('checks the previous tail type at a newly declared position', async () => {
    const before = await parse('request', pet(tuple([string], string)));
    const after = await parse('request', pet(tuple([string, integer], string)));
    expect(diffSpecs(before, after).changes).toMatchObject([
      {
        kind: 'model-modified',
        classification: 'breaking',
        fieldChanges: [{ details: 'type changed from [string, ...string[]] to [string, integer, ...string[]]' }],
      },
    ]);
  });

  it.each(['request', 'response'] as const)('also judges a direct %s tuple by side', async (side) => {
    const first = await parse(side, tuple([string], false));
    const pair = await parse(side, tuple([string, integer], false));
    const [before, after] = side === 'request' ? [first, pair] : [pair, first];
    expect(diffSpecs(before, after).changes).toMatchObject([
      { kind: 'operation-modified', classification: 'additive' },
    ]);
    expect(diffSpecs(after, before).changes).toMatchObject([
      { kind: 'operation-modified', classification: 'breaking' },
    ]);
  });
});

describe('tuple limits and iterators (#944)', () => {
  it('checks the limit at a position that used to be in the tail', async () => {
    const a = await parse('request', pet(tuple([string], integer)));
    const b = await parse('request', pet(tuple([string, { ...integer, minimum: 10 }], integer)));
    expect(diffSpecs(a, b).changes).toMatchObject([{ classification: 'breaking' }]);
    const c = await parse('request', tuple([string], integer));
    const d = await parse('request', tuple([string, { ...integer, minimum: 10 }], integer));
    expect(diffSpecs(c, d).changes).toMatchObject([{ classification: 'breaking' }]);
  });
  it('does not treat a tuple as a paginated array of its tail type', async () => {
    for (const items of [false, integer, undefined]) {
      const parsed = await parse('response', tuple([string, integer], items), {}, true);
      expect(operation(parsed).pagination).toBeUndefined();
    }
  });
});

describe('tuples behind nullable wrappers and pointers (#944)', () => {
  const pair = { ...tuple([string, integer], false), type: ['array', 'null'] };
  const pointer = ref('Holder/properties/pair');
  it.each([pair, pointer, { oneOf: [pointer, { type: 'null' }] }])(
    'suppresses cursor detection for %j',
    async (schema) => {
      const parsed = await parse('response', schema, { Holder: object({ pair }) }, true);
      expect(operation(parsed).pagination).toBeUndefined();
    },
  );
  it('still paginates a nullable homogeneous array through a pointer', async () => {
    const list = { type: ['array', 'null'], items: string };
    const parsed = await parse('response', pointer, { Holder: object({ pair: list }) }, true);
    expect(operation(parsed).pagination).toMatchObject({ strategy: 'cursor', itemType: str });
  });
});
