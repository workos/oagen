import { describe, expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const pet = (kind: object) => ({ type: 'object', required: ['kind'], properties: { kind } });
const cat = ref('Cat');
const dog = ref('Dog');

describe.each(['oneOf', 'anyOf'])('wire compatibility of a tagged %s and a single schema (#949)', (keyword) => {
  const union = { [keyword]: [cat, dog], discriminator: { propertyName: 'kind' } };
  const pinned = {
    components: {
      schemas: {
        Cat: pet({ const: 'cat' }),
        Dog: pet({ enum: ['dog'] }),
      },
    },
  };

  it('allows a response to narrow to an existing branch and a request to widen from it', () => {
    expect(schemaVerdict(pinned, union, pinned, cat, 'response')).toBe('additive');
    expect(schemaVerdict(pinned, dog, pinned, union, 'request')).toBe('additive');
    expect(schemaVerdict(pinned, cat, pinned, union, 'response')).toBe('breaking');
    expect(schemaVerdict(pinned, union, pinned, dog, 'request')).toBe('breaking');
  });

  it('checks the other fields of a branch with the right tag', () => {
    const extra = { ...pet({ const: 'cat' }), required: ['kind', 'age'] };
    const strict = { components: { schemas: { ...pinned.components.schemas, Cat: extra } } };
    expect(schemaVerdict(strict, union, pinned, cat, 'response')).toBe('breaking');
    expect(schemaVerdict(pinned, cat, strict, union, 'request')).toBe('breaking');
  });

  const unrestricted = pet({ type: 'string' });
  const implicit = { components: { schemas: { Cat: unrestricted, Dog: unrestricted } } };

  it('checks a standalone tag against implicit values and explicit aliases', () => {
    const mapped = { ...union, discriminator: { propertyName: 'kind', mapping: { kitten: 'Cat' } } };
    const kitten = pet({ enum: ['kitten'] });
    expect(schemaVerdict(implicit, union, {}, kitten, 'response')).toBe('breaking');
    expect(schemaVerdict({}, kitten, implicit, union, 'request')).toBe('breaking');
    expect(schemaVerdict(implicit, mapped, {}, kitten, 'response')).toBe('additive');
    expect(schemaVerdict({}, kitten, implicit, mapped, 'request')).toBe('additive');
    expect(schemaVerdict(implicit, mapped, {}, pet({ const: 'Cat' }), 'response')).toBe('breaking');
  });

  it('allows a standalone reader to accept every tag, but rejects an unbounded sender', () => {
    expect(schemaVerdict({}, unrestricted, implicit, union, 'response')).toBe('additive');
    expect(schemaVerdict(implicit, union, {}, unrestricted, 'request')).toBe('additive');
    expect(schemaVerdict(implicit, union, {}, unrestricted, 'response')).toBe('breaking');
    expect(schemaVerdict({}, unrestricted, implicit, union, 'request')).toBe('breaking');
  });
});
