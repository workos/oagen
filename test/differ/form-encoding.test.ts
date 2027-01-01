import { describe, expect, it } from 'vitest';
import { unpairedParts } from '../../src/differ/form-encoding.js';

const text = { type: 'string' };
const form = (properties: object) => ({ type: 'object', properties });

describe('unpairedParts', () => {
  it('lists the parts that only one of the two schemas declares', () => {
    const before = { document: {}, schema: form({ photo: text, name: text }) };
    const after = { document: {}, schema: form({ photo: text, caption: text }) };
    expect([...unpairedParts(before, after)].sort()).toEqual(['caption', 'name']);
    expect([...unpairedParts(after, before)].sort()).toEqual(['caption', 'name']);
    expect(unpairedParts(before, before).size).toBe(0);
  });

  it('reads the parts of a component and of each `allOf` member', () => {
    const document = { openapi: '3.1.0', components: { schemas: { Form: form({ photo: text }) } } };
    const reference = { $ref: '#/components/schemas/Form' };
    const inline = { document: {}, schema: form({ photo: text }) };
    expect(unpairedParts(inline, { document, schema: reference }).size).toBe(0);
    const extended = { document, schema: { allOf: [reference, form({ caption: text })] } };
    expect([...unpairedParts(inline, extended)]).toEqual(['caption']);
  });

  it('gives no part for a body with no schema', () => {
    expect(unpairedParts({ document: {}, schema: undefined }, { document: {}, schema: undefined }).size).toBe(0);
    expect([
      ...unpairedParts({ document: {}, schema: undefined }, { document: {}, schema: form({ photo: text }) }),
    ]).toEqual(['photo']);
  });
});
