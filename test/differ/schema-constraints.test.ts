import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import { constraintsShift, constraintsTightened } from '../../src/differ/constraints.js';
import type { Constraints, TypeRef } from '../../src/ir/types.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { constraintSchema } from '../../src/utils/schema-rules.js';
import { extractConstraints } from '../../src/parser/schemas.js';

const string = { type: 'string' };
const owner = { type: 'object', properties: { email: string, phone: string } };
const array = { type: 'array', items: string };
const cat = { const: 'cat' };
const needsPhone = { required: ['phone'] };
const hasEmail = { required: ['email'] };
const condition: Constraints = { if: hasEmail, ...thenSchema(needsPhone), else: hasEmail };

function thenSchema(value: boolean | Record<string, unknown>): Constraints {
  // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema, never a function.
  return { then: value };
}

function pet(openapi: string, site: 'request' | 'response', restricted: boolean) {
  const limit = (schema: object, keywords: Constraints) => (restricted ? { ...schema, ...keywords } : schema);
  const properties = {
    name: string,
    photo: limit(string, { contentEncoding: 'base64' }),
    media: limit(string, { contentMediaType: 'image/png' }),
    status: limit(string, { not: { const: 'unknown' } }),
    owner: limit(owner, condition),
    customer: limit(owner, { dependentSchemas: { email: needsPhone } }),
    billing: limit(owner, { unevaluatedProperties: false }),
    labels: limit({ type: 'object', additionalProperties: string }, { propertyNames: { pattern: '^[a-z]+$' } }),
    tags: limit(array, { contains: cat }),
    more: { ...array, contains: cat, minContains: restricted ? 2 : 1 },
    fewer: { ...array, contains: cat, maxContains: restricted ? 2 : 3 },
  };
  const schema = { type: 'object', required: ['name'], properties };
  const content = { 'application/json': { schema } };
  return {
    openapi,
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

describe.each(['3.0.3', '3.1.0'])('schema constraints in OpenAPI %s (#942)', (openapi) => {
  it.each([
    ['request', 'CreatePetRequest', 2, 1],
    ['response', 'CreatePetResponse', 1, 2],
  ] as const)('reports every keyword tightened or loosened on a %s', async (site, name, tighter, looser) => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-942-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const open = join(dir, 'open.json');
      const limited = join(dir, 'limited.json');
      await writeFile(open, JSON.stringify(pet(openapi, site, false)));
      await writeFile(limited, JSON.stringify(pet(openapi, site, true)));
      for (const [old, next, exitCode] of [
        [open, limited, tighter],
        [limited, open, looser],
      ] as const) {
        log.mockClear();
        await expect(diffCommand({ old, new: next })).rejects.toMatchObject({ exitCode });
        const { changes } = JSON.parse(log.mock.calls[0][0]);
        const classification = exitCode === 2 ? 'breaking' : 'additive';
        const model = changes.find((change: { name: string }) => change.name === name);
        expect(model).toMatchObject({ kind: 'model-modified', classification });
        for (const [fieldName, keyword] of Object.entries({
          photo: 'contentEncoding',
          media: 'contentMediaType',
          status: 'not',
          owner: 'if',
          customer: 'dependentSchemas',
          billing: 'unevaluatedProperties',
          labels: 'propertyNames',
          tags: 'contains',
          more: 'minContains',
          fewer: 'maxContains',
        })) {
          expect(model.fieldChanges).toContainEqual(
            expect.objectContaining({
              kind: 'field-constraints-changed',
              fieldName,
              classification,
              details: expect.stringContaining(keyword),
            }),
          );
        }
        expect(model.fieldChanges).toContainEqual(
          expect.objectContaining({
            fieldName: 'owner',
            [old === open ? 'newConstraints' : 'oldConstraints']: condition,
            details: expect.stringMatching(/if .*; then .*; else /),
          }),
        );
      }
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('schema constraint comparison (#942)', () => {
  it('uses one as the default match count only when contains applies', () => {
    expect(constraintsTightened({ contains: cat }, { contains: cat, minContains: 1 })).toBe(false);
    expect(constraintsTightened({ contains: cat, minContains: 0 }, { contains: cat })).toBe(true);
    expect(constraintsTightened(undefined, { contains: cat, minContains: 0 })).toBe(false);
    expect(constraintsTightened(undefined, { contains: cat, minContains: 0, maxContains: 0 })).toBe(true);
    expect(constraintsTightened({ minContains: 1, maxContains: 5 }, { minContains: 2, maxContains: 3 })).toBe(false);
    expect(constraintsTightened({ contains: cat }, { minContains: 2 })).toBe(false);
    expect(constraintsTightened({ contains: cat }, { contains: cat, maxContains: 5 })).toBe(true);
  });

  it('keeps match counts and conditional branches scoped to their own allOf member', () => {
    const matches = { contains: cat, minContains: 1 };
    const rule = { if: hasEmail, ...thenSchema(needsPhone) };
    for (const reverse of [true, false]) {
      const counts = [matches, { minContains: 3, maxContains: 4 }];
      const branches = [rule, { ...thenSchema(false), else: false }];
      expect(extractConstraints({ allOf: reverse ? counts.reverse() : counts })).toEqual(matches);
      expect(extractConstraints({ allOf: reverse ? branches.reverse() : branches })).toEqual(rule);
    }
  });

  it('compares named dependencies individually and keeps property names that look like keywords', () => {
    const first = { dependentSchemas: { description: needsPhone } };
    const more = { dependentSchemas: { ...first.dependentSchemas, ['__proto__']: hasEmail } };
    const parsed = extractConstraints(more)!;
    expect(parsed).toEqual(more);
    expect(parsed.dependentSchemas!.description).not.toBe(needsPhone);
    expect(constraintsTightened(first, parsed)).toBe(true);
    expect(constraintsTightened(parsed, first)).toBe(false);
  });

  it('ignores order and annotations in a subschema but keeps literal data and reports uncertain rewrites', () => {
    const before = { not: { required: ['x', 'y'], const: { title: 'x' } } };
    const after = { not: { description: 'other', const: { title: 'x' }, required: ['y', 'x'] } };
    expect(constraintsShift({ constraints: before }, { constraints: after })).toBeUndefined();
    expect(
      constraintsShift({ constraints: before }, { constraints: { not: { const: { title: 'y' } } } }),
    ).toMatchObject({
      tightened: true,
      widensResponse: true,
      details: 'not {"const":{"title":"x"},"required":["x","y"]} → {"const":{"title":"y"}}',
    });
  });

  it('applies only the active conditional branches and respects boolean schemas', () => {
    expect(constraintsTightened(undefined, { if: hasEmail })).toBe(false);
    expect(constraintsTightened(undefined, thenSchema(needsPhone))).toBe(false);
    expect(constraintsTightened(undefined, { if: false, ...thenSchema(false) })).toBe(false);
    expect(constraintsTightened(undefined, { if: false, else: false })).toBe(true);
    expect(constraintsTightened({ if: hasEmail }, { if: hasEmail, ...thenSchema(needsPhone) })).toBe(true);
    expect(constraintsTightened({ if: hasEmail, ...thenSchema(needsPhone) }, { if: hasEmail })).toBe(false);
    expect(constraintsTightened({ unevaluatedProperties: false }, { unevaluatedProperties: string })).toBe(false);
    expect(constraintsTightened({ propertyNames: true }, { propertyNames: false })).toBe(true);
    expect(constraintsTightened({ not: true }, { not: false })).toBe(false);
    expect(constraintsTightened(undefined, { not: true })).toBe(true);
  });

  it('tracks a replaced media type in both directions, including on nested types', () => {
    const list = (contentMediaType: string): TypeRef => ({
      kind: 'array',
      items: { kind: 'primitive', type: 'string', constraints: { contentMediaType } },
    });
    expect(constraintsShift({ type: list('image/png') }, { type: list('image/jpeg') })).toMatchObject({
      tightened: true,
      widensResponse: true,
      details: "items.contentMediaType 'image/png' → 'image/jpeg'",
    });
  });
});

describe('rules in references and conjunctions (#958)', () => {
  const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });

  it('detects a change to a primitive matcher behind an unchanged reference', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-942-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const doc = (minLength: number) => {
        const tags = { ...array, contains: ref('Match') };
        const content = { 'application/json': { schema: { type: 'object', properties: { tags } } } };
        const post = {
          operationId: 'createPet',
          requestBody: { content },
          responses: { '201': { description: 'ok' } },
        };
        return {
          openapi: '3.1.0',
          info: { title: 'Pets', version: '1' },
          paths: { '/pets': { post } },
          components: { schemas: { Match: { ...string, minLength } } },
        };
      };
      const old = join(dir, 'old.json');
      const next = join(dir, 'new.json');
      await writeFile(old, JSON.stringify(doc(1)));
      await writeFile(next, JSON.stringify(doc(2)));
      for (const wire of [false, true]) {
        log.mockClear();
        await expect(diffCommand({ old, new: next, wire })).rejects.toMatchObject({ exitCode: 2 });
        const { changes } = JSON.parse(log.mock.calls[0][0]);
        if (wire) expect(changes).toContainEqual(expect.objectContaining({ kind: 'request-body-changed' }));
        else
          expect(changes[0].fieldChanges[0]).toMatchObject({
            fieldName: 'tags',
            classification: 'breaking',
            oldConstraints: { contains: { ...string, minLength: 1 } },
            newConstraints: { contains: { ...string, minLength: 2 } },
          });
      }
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('follows aliases while keeping applicable siblings and ignoring documentation', () => {
    const lookup = (pointer: string) => (pointer.endsWith('Alias') ? ref('Match') : string);
    const described = { ...ref('Alias'), description: 'A matcher.' };
    expect(constraintSchema(described, lookup, true)).toEqual(string);
    const narrower = { ...described, minLength: 2 };
    expect(constraintSchema(narrower, lookup, false)).toEqual(string);
    expect(constraintSchema(narrower, lookup, true)).toMatchObject({ minLength: 2 });
  });

  it('keeps an independent negation when nullability already reflects a veto', () => {
    const veto = { not: { type: 'null' } };
    const rule = { not: cat };
    expect(extractConstraints({ allOf: [rule, veto] })).toEqual(rule);
    expect(extractConstraints({ allOf: [veto, rule] })).toEqual(rule);
  });

  it('bundles recursive and shared targets once and leaves literal references alone', () => {
    const schemas: Record<string, unknown> = { Node0: { properties: { loop: ref('Node1') } } };
    for (let i = 1; i <= 512; i++) {
      const child = ref('Node' + (i - 1));
      schemas['Node' + i] = { properties: { left: child, right: child } };
    }
    const resolve = (pointer: string) => schemas[pointer.split('/').at(-1)!];
    const input = { properties: { tree: ref('Node512') }, const: ref('Literal') };
    const rule = constraintSchema(input, resolve, true) as Record<string, unknown>;
    expect(Object.keys(rule.$defs as object)).toHaveLength(513);
    expect(rule.const).toEqual(ref('Literal'));
    expect(input.properties.tree).toEqual(ref('Node512'));
    const before = { components: { schemas } };
    const after = { components: { schemas: { ...schemas, Node0: { ...string, minLength: 3 } } } };
    const matcher = { ...array, contains: input };
    expect(schemaVerdict(before, matcher, after, matcher, 'request')).toBe('breaking');
  });

  it.each([
    [
      { dependentSchemas: { email: needsPhone } },
      { dependentSchemas: { email: hasEmail } },
      { dependentSchemas: { email: { required: ['phone', 'name'] } } },
    ],
    [{ not: cat }, { not: { const: 'dog' } }, { not: { enum: ['cat', 'bird'] } }],
    [
      { contains: cat, minContains: 1 },
      { contains: { const: 'dog' }, minContains: 3 },
      { contains: cat, minContains: 2 },
    ],
    [
      { if: hasEmail, ...thenSchema(needsPhone) },
      { if: needsPhone, else: hasEmail },
      { if: hasEmail, ...thenSchema(false) },
    ],
  ])('retains the first rule under a repeated keyword %j', (first, second, changed) => {
    const before = { allOf: [first, second] };
    const after = { allOf: [changed, second] };
    const old = extractConstraints(before);
    expect(old).toMatchObject({ ...first, allOf: [second] });
    expect(constraintsTightened(old, extractConstraints(after))).toBe(true);
    expect(constraintsTightened(old, extractConstraints({ allOf: [second, first] }))).toBe(false);
    expect(constraintsTightened(old, extractConstraints(second))).toBe(false);
    expect(constraintsTightened(extractConstraints(second), old)).toBe(true);
    expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
    expect(schemaVerdict({}, before, {}, second, 'request')).toBe('additive');
  });

  it('compares boolean matchers with both bounds in the right direction', () => {
    const cats = { contains: cat };
    const any = { contains: true };
    const none = { contains: false };
    expect(constraintsShift({ constraints: cats }, { constraints: any })).toMatchObject({
      tightened: false,
      widensResponse: true,
    });
    expect(constraintsShift({ constraints: any }, { constraints: cats })).not.toHaveProperty('widensResponse');
    expect(schemaVerdict({}, cats, {}, any, 'request')).toBe('additive');
    expect(schemaVerdict({}, any, {}, cats, 'response')).toBe('additive');
    expect(constraintsTightened(cats, { ...any, minContains: 2 })).toBe(true);
    expect(constraintsTightened(cats, { ...any, maxContains: 2 })).toBe(true);
    expect(constraintsTightened({ ...any, maxContains: 2 }, { ...cats, minContains: 0, maxContains: 2 })).toBe(false);
    expect(constraintsTightened({ ...any, maxContains: 2 }, { ...cats, minContains: 0, maxContains: 1 })).toBe(true);
    expect(constraintsTightened(none, cats)).toBe(false);
    expect(constraintsTightened({ ...none, minContains: 0 }, cats)).toBe(true);
    expect(constraintsTightened(cats, { ...none, minContains: 0, maxContains: 0 })).toBe(false);
    expect(constraintsTightened(cats, none)).toBe(true);
  });
});
