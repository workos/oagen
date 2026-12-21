import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import { constraintsShift } from '../../src/differ/constraints.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { extractConstraints } from '../../src/parser/schemas.js';

const fields = { properties: { x: { type: 'string' } } };
const closed = { unevaluatedProperties: false };
const together = { type: 'object', ...fields, ...closed };
const separate = { type: 'object', ...fields, allOf: [closed] };

function document(side: 'request' | 'response', schema: object) {
  const content = { 'application/json': { schema } };
  const post = {
    operationId: 'createPet',
    ...(side === 'request' && { requestBody: { content } }),
    responses: { '201': { description: 'Created', ...(side === 'response' && { content }) } },
  };
  return { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } } };
}

describe('unevaluatedProperties scope (#958)', () => {
  it.each([
    ['request', false, 2, 1],
    ['request', true, 2, 1],
    ['response', false, 1, 2],
    ['response', true, 1, 2],
  ] as const)('detects moving the rule off the %s properties (wire = %s)', async (side, wire, tighter, looser) => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-958-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const wide = join(dir, 'wide.json');
      const narrow = join(dir, 'narrow.json');
      await writeFile(wide, JSON.stringify(document(side, together)));
      await writeFile(narrow, JSON.stringify(document(side, separate)));
      for (const [old, next, exitCode] of [
        [wide, narrow, tighter],
        [narrow, wide, looser],
      ] as const) {
        log.mockClear();
        await expect(diffCommand({ old, new: next, wire })).rejects.toMatchObject({ exitCode });
        const { changes } = JSON.parse(log.mock.calls[0][0]);
        expect(changes).toContainEqual(
          expect.objectContaining({ classification: exitCode === 2 ? 'breaking' : 'additive' }),
        );
        if (!wire) expect(JSON.stringify(changes)).toContain('unevaluatedProperties');
      }
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('counts fields evaluated by a successful child, even through allOf', () => {
    const parent = { type: 'object', allOf: [fields], ...closed };
    const before = { constraints: extractConstraints(together) };
    const after = { constraints: extractConstraints(parent) };
    expect(constraintsShift(before, after)).toBeUndefined();
    expect(schemaVerdict({}, together, {}, parent, 'request')).toBeUndefined();
  });

  it.each(['anyOf', 'oneOf'])('keeps %s evaluations with the rule that can see them', (keyword) => {
    const union = { type: 'object', [keyword]: [fields] };
    const wide = { ...union, ...closed };
    const narrow = { ...union, allOf: [closed] };
    const before = { constraints: extractConstraints(wide) };
    const after = { constraints: extractConstraints(narrow) };
    expect(constraintsShift(before, after)).toMatchObject({ tightened: true });
    expect(schemaVerdict({}, wide, {}, narrow, 'request')).toBe('breaking');
    expect(schemaVerdict({}, narrow, {}, wide, 'request')).toBe('additive');
    expect(schemaVerdict({}, wide, {}, narrow, 'response')).toBe('additive');
    expect(schemaVerdict({}, narrow, {}, wide, 'response')).toBe('breaking');
  });

  it.each(['anyOf', 'oneOf'])('preserves %s annotations through references and nested conjunctions', (keyword) => {
    const doc = { openapi: '3.1.0', components: { schemas: { Fields: fields } } };
    const union = { [keyword]: [{ type: 'null' }, { allOf: [{ $ref: '#/components/schemas/Fields' }] }] };
    const wide = { ...union, ...closed };
    const narrow = { ...union, allOf: [closed] };
    expect(schemaVerdict(doc, wide, doc, narrow, 'request')).toBe('breaking');
    expect(schemaVerdict(doc, narrow, doc, wide, 'request')).toBe('additive');
    expect(schemaVerdict(doc, wide, doc, wide, 'request')).toBeUndefined();
  });

  it.each(['anyOf', 'oneOf'])('does not apply an open %s branch to a different tag', (keyword) => {
    const tagged = (tag: string) => ({ type: 'object', properties: { kind: { const: tag } }, required: ['kind'] });
    const union = { [keyword]: [{ ...tagged('open'), additionalProperties: true }, tagged('other')] };
    const wide = { ...union, unevaluatedProperties: true };
    const narrow = { ...union, ...closed };
    expect(schemaVerdict({}, wide, {}, narrow, 'request')).toBe('breaking');
    expect(schemaVerdict({}, narrow, {}, wide, 'request')).toBe('additive');
  });

  it.each(['anyOf', 'oneOf'])('checks a named %s request with only one open branch in SDK mode', async (keyword) => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-955-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
      const variant = (tag: string) => ({
        type: 'object',
        properties: { kind: { type: 'string', const: tag } },
        required: ['kind'],
      });
      const write = async (tight: boolean) => {
        const path = join(dir, tight ? 'tight.json' : 'open.json');
        const schemas = {
          Cat: { ...variant('cat'), additionalProperties: true },
          Dog: variant('dog'),
          Choice: { [keyword]: [ref('Cat'), ref('Dog')], ...(tight && closed) },
        };
        await writeFile(path, JSON.stringify({ ...document('request', ref('Choice')), components: { schemas } }));
        return path;
      };
      const old = await write(false);
      const next = await write(true);
      for (const wire of [false, true]) {
        await expect(diffCommand({ old, new: next, wire })).rejects.toMatchObject({ exitCode: 2 });
        await expect(diffCommand({ old: next, new: old, wire })).rejects.toMatchObject({ exitCode: 1 });
      }
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retains the individual evaluations of sibling alternatives in SDK constraints', () => {
    const branch = { properties: { y: { type: 'integer' } } };
    const union = { oneOf: [fields, branch] };
    const wide = { constraints: extractConstraints({ ...union, ...closed }) };
    const narrow = { constraints: extractConstraints({ ...union, allOf: [closed] }) };
    expect(constraintsShift(wide, narrow)).toMatchObject({ tightened: true });
    const open = { additionalProperties: true };
    const both = { constraints: extractConstraints({ oneOf: [open, open], ...closed }) };
    const mixed = { constraints: extractConstraints({ oneOf: [open, branch], ...closed }) };
    expect(constraintsShift(both, mixed)).toMatchObject({ tightened: true });
    expect(constraintsShift(mixed, both)).toMatchObject({ tightened: false, widensResponse: true });
  });

  it('does not apply object restrictions to a null alternative', () => {
    const union = { oneOf: [{ type: 'null' }, { type: 'object', additionalProperties: true }] };
    const narrow = { ...union, ...closed };
    expect(extractConstraints(narrow)?.unevaluatedPropertiesScope).toBe(true);
    expect(schemaVerdict({}, union, {}, narrow, 'request')).toBeUndefined();
  });

  it.each([
    ['oneOf', false],
    ['anyOf', false],
    ['oneOf', true],
    ['anyOf', true],
  ] as const)('matches %s scopes by named variant across reordering (nullable %s)', async (keyword, nullable) => {
    const dir = await mkdtemp(join(tmpdir(), 'oagen-scope-order-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
      const write = async (file: string, variants: string[], openCat: boolean) => {
        const path = join(dir, file + '.json');
        const schemas = {
          Cat: {
            type: 'object',
            properties: { whiskers: { type: 'number' } },
            ...(openCat && { additionalProperties: true }),
          },
          Dog: { type: 'object', properties: { bark: { type: 'string' } } },
          Choice: { ...closed, [keyword]: [...(nullable ? [{ type: 'null' }] : []), ...variants.map(ref)] },
        };
        await writeFile(path, JSON.stringify({ ...document('request', ref('Choice')), components: { schemas } }));
        return path;
      };
      const old = await write('old', ['Cat', 'Dog'], false);
      const same = await write('same', ['Dog', 'Cat'], false);
      const open = await write('open', ['Dog', 'Cat'], true);
      await expect(diffCommand({ old, new: same })).rejects.toMatchObject({ exitCode: 0 });
      await expect(diffCommand({ old: open, new: old })).rejects.toMatchObject({ exitCode: 2 });
      await expect(diffCommand({ old, new: open })).rejects.toMatchObject({ exitCode: 1 });
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps referenced scopes distinct from keywords beside the reference', () => {
    const doc = { openapi: '3.1.0', components: { schemas: { Fields: fields, Closed: closed } } };
    const parent = { type: 'object', $ref: '#/components/schemas/Fields', ...closed };
    const child = { type: 'object', $ref: '#/components/schemas/Closed', ...fields };
    expect(schemaVerdict(doc, together, doc, parent, 'request')).toBeUndefined();
    expect(schemaVerdict(doc, parent, doc, child, 'request')).toBe('breaking');
    expect(schemaVerdict(doc, child, doc, parent, 'request')).toBe('additive');
  });

  it.each([{ patternProperties: { '^x': {} } }, { additionalProperties: true }])(
    'preserves evaluation by %j inside an allOf',
    (evaluated) => {
      const wide = { ...evaluated, ...closed };
      const narrow = { allOf: [evaluated, closed] };
      const before = { constraints: extractConstraints(wide) };
      const after = { constraints: extractConstraints(narrow) };
      expect(constraintsShift(before, after)).toMatchObject({ tightened: true });
      expect(constraintsShift(after, before)).toMatchObject({ tightened: false, widensResponse: true });
      expect(schemaVerdict({}, wide, {}, narrow, 'request')).toBe('breaking');
      expect(schemaVerdict({}, narrow, {}, wide, 'request')).toBe('additive');
    },
  );
});
