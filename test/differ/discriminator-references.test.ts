import { describe, expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const pet = (kind: object) => ({ type: 'object', required: ['kind'], properties: { kind } });
const union = (name: string, mapping?: Record<string, string>) => ({
  oneOf: [ref(name), ref('Dog')],
  discriminator: { propertyName: 'kind', mapping },
});
const unpinned = pet({ type: 'string' });
const document = (kind: object, extra: object = {}) => ({
  components: { schemas: { Cat: pet(kind), Feline: pet(kind), Dog: unpinned, ...extra } },
});

describe.each(['request', 'response'] as const)('discriminator references in a %s (#949)', (side) => {
  it('reads a string pin under a nullable union before using the component key', () => {
    const doc = document({ oneOf: [{ const: 'kitten' }, { type: 'null' }] });
    const changed = document({ oneOf: [{ const: 'tiger' }, { type: 'null' }] });
    expect(schemaVerdict(doc, union('Cat'), doc, union('Feline'), side)).toBeUndefined();
    expect(schemaVerdict(doc, union('Cat'), changed, union('Feline'), side)).toBe('breaking');
  });

  it('retains the null alternative when comparing a branch to a standalone schema', () => {
    const doc = document({ oneOf: [{ const: 'kitten' }, { type: 'null' }] });
    const [before, after] = side === 'request' ? [ref('Cat'), union('Cat')] : [union('Cat'), ref('Cat')];
    expect(schemaVerdict(doc, before, doc, after, side)).toBe('additive');
    expect(schemaVerdict(doc, after, doc, before, side)).toBe('breaking');
  });

  it('follows references, allOf and nested nullable wrappers', () => {
    const doc = document(ref('Kind'), {
      Kind: { anyOf: [ref('Option'), ref('Nothing')] },
      Option: { oneOf: [{ allOf: [ref('Pin')] }, { const: null }] },
      Pin: { type: 'string', enum: ['kitten'] },
      Nothing: { enum: [null] },
    });
    expect(schemaVerdict(doc, union('Cat'), doc, union('Feline'), side)).toBeUndefined();
  });

  it('falls back to the key for an ambiguous property or a recursive wrapper', () => {
    const ambiguous = document({ anyOf: [{ const: 'cat' }, { const: 'kitten' }, { type: 'null' }] });
    const recursive = document(ref('Kind'), {
      Kind: { oneOf: [ref('Alias'), { type: 'null' }] },
      Alias: ref('Kind'),
    });
    for (const doc of [ambiguous, recursive]) {
      expect(schemaVerdict(doc, union('Cat'), doc, union('Feline'), side)).toBe('breaking');
    }
  });

  it('matches an explicit target through component aliases', () => {
    const doc = document({ type: 'string' }, { Alias: ref('Cat'), Second: ref('Alias') });
    for (const target of [ref('Alias').$ref, 'Second']) {
      expect(schemaVerdict(doc, union('Cat'), doc, union('Cat', { Cat: target }), side)).toBeUndefined();
      expect(schemaVerdict(doc, union('Cat'), doc, union('Cat', { kitten: target }), side)).toBe('breaking');
    }
  });

  it('stops at the first branch the alias chain names', () => {
    const doc = document({ type: 'string' }, { Cat: ref('Dog'), Alias: ref('Cat') });
    const mapped = union('Cat', { Cat: ref('Alias').$ref });
    expect(schemaVerdict(doc, union('Cat'), doc, mapped, side)).toBeUndefined();
  });

  it('does not match a cyclic alias chain to an unrelated branch', () => {
    const doc = document({ type: 'string' }, { Alias: ref('Loop'), Loop: ref('Alias') });
    const mapped = union('Cat', { Cat: ref('Alias').$ref });
    expect(schemaVerdict(doc, union('Cat'), doc, mapped, side)).toBe('breaking');
  });
});
