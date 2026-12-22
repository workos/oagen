import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const nil = { type: 'null' };
const object = { type: 'object', properties: { name: string } };
const status = { ...string, enum: ['draft', 'published'] };
const note = (title: unknown) => ({ type: 'object', required: ['title'], properties: { title } });

it.each([
  [{ type: ['string', 'null'] }, [string, nil]],
  [{ ...string, nullable: true }, [string, nil]],
  [{ ...object, type: ['object', 'null'] }, [object, nil]],
  [{ type: ['string', 'null'], enum: [...status.enum, null] }, [status, nil]],
  [{ type: ['string', 'integer'], minLength: 3 }, [{ ...string, minLength: 3 }, { type: 'integer' }]],
])('matches %j against its equivalent union in either direction', (list, alternatives) => {
  for (const keyword of ['oneOf', 'anyOf']) {
    const union = { [keyword]: alternatives };
    for (const side of ['request', 'response'] as const) {
      expect(schemaVerdict({}, note(list), {}, note(union), side)).toBeUndefined();
      expect(schemaVerdict({}, note(union), {}, note(list), side)).toBeUndefined();
    }
  }
});

it('keeps restrictions on individual types and excludes types removed by an enum', () => {
  const list = { type: ['string', 'null'] };
  const restricted = { oneOf: [{ ...string, minLength: 3 }, nil] };
  expect(schemaVerdict({}, list, {}, restricted, 'request')).toBe('breaking');
  expect(schemaVerdict({}, { ...list, enum: status.enum }, {}, { anyOf: [status, nil] }, 'response')).toBe('breaking');
  expect(schemaVerdict({}, { ...list, enum: status.enum }, {}, { anyOf: [status, nil] }, 'request')).toBe('additive');
});

it('keeps overlapping oneOf branches distinct from a type list', () => {
  const list = { type: ['number', 'integer'] };
  const union = { oneOf: [{ type: 'number' }, { type: 'integer' }] };
  expect(schemaVerdict({}, list, {}, union, 'request')).toBe('breaking');
});

it.each(['anyOf', 'oneOf'])('matches an untyped enum against %s by the types of its values', (keyword) => {
  const choices = { enum: ['draft', null] };
  const union = { [keyword]: [{ ...string, enum: ['draft'] }, nil] };
  for (const side of ['request', 'response'] as const) {
    expect(schemaVerdict({}, choices, {}, union, side)).toBeUndefined();
    expect(schemaVerdict({}, union, {}, choices, side)).toBeUndefined();
  }
  expect(schemaVerdict({}, { enum: ['draft', 'published', null] }, {}, union, 'request')).toBe('breaking');
  expect(schemaVerdict({}, { ...choices, type: 'string' }, {}, union, 'response')).toBe('breaking');
});
