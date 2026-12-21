import { describe, expect, it } from 'vitest';
import { contentVerdict, parameterVerdict } from '../../src/differ/wire-content.js';

const json = { 'application/json': { schema: { type: 'string' } } };
const any = { '*/*': { schema: { type: 'string' } } };

describe('media ranges and parameters on the wire (#938)', () => {
  it('accepts a wider input but rejects a wider output', () => {
    expect(contentVerdict({}, json, {}, any, 'request')).toBe('additive');
    expect(contentVerdict({}, json, {}, any, 'response')).toBe('breaking');
    expect(contentVerdict({}, any, {}, json, 'request')).toBe('breaking');
    expect(contentVerdict({}, any, {}, json, 'response')).toBe('additive');
  });
  it('compares the specific schema even when a wildcard still matches', () => {
    const specific = { ...any, 'application/json': { schema: { type: 'integer' } } };
    expect(contentVerdict({}, any, {}, specific, 'request')).toBe('breaking');
    expect(contentVerdict({}, any, {}, specific, 'response')).toBe('breaking');
  });
  it('folds the media type essence but respects parameters', () => {
    expect(
      contentVerdict({}, json, {}, { 'Application/JSON; charset=utf-8': json['application/json'] }, 'request'),
    ).toBeUndefined();
    expect(contentVerdict({}, json, {}, { 'application/json; version=2': json['application/json'] }, 'request')).toBe(
      'breaking',
    );
  });
  it('matches the HTTP spelling of numeric query values without weakening type checks', () => {
    const query = (schema: unknown) => ({ in: 'query', schema });
    const numbers = query({ type: 'integer', enum: [1, 2] });
    const strings = query({ type: 'string', enum: ['1', '2'] });
    const other = query({ type: 'string', enum: ['1', '02'] });
    expect(parameterVerdict({}, numbers, {}, strings, 'request')).toBeUndefined();
    expect(parameterVerdict({}, strings, {}, numbers, 'request')).toBeUndefined();
    expect(parameterVerdict({}, numbers, {}, other, 'request')).toBe('breaking');
    expect(parameterVerdict({}, numbers, {}, query({ type: 'string' }), 'request')).toBe('additive');
    expect(parameterVerdict({}, query({ type: 'string' }), {}, query({ type: 'integer' }), 'request')).toBe('breaking');
    expect(parameterVerdict({}, query({ type: 'number' }), {}, query({ type: 'integer' }), 'request')).toBe('breaking');
  });

  it('reads the location defaults for query parameters', () => {
    const a = { in: 'query', schema: { type: 'boolean' } };
    const b = { in: 'query', schema: { type: 'string', enum: ['true', 'false'] }, style: 'form', explode: true };
    expect(parameterVerdict({}, a, {}, b, 'request')).toBeUndefined();
    expect(parameterVerdict({}, a, {}, { ...b, required: true }, 'request')).toBe('breaking');
    expect(parameterVerdict({}, a, {}, { ...b, style: 'pipeDelimited' }, 'request')).toBe('breaking');
    expect(parameterVerdict({}, a, {}, { ...b, allowReserved: true }, 'request')).toBe('breaking');
  });
});

describe('constraints on serialized parameter values', () => {
  const query = (schema: unknown) => ({ in: 'query', schema });
  const boolean = { type: 'boolean' };
  const words = { type: 'string', enum: ['true', 'false'] };
  const numbers = { type: 'integer', enum: [1, 2] };
  const digits = { type: 'string', enum: ['1', '2'] };

  it.each([
    [boolean, { ...words, pattern: '^true$' }],
    [boolean, { ...words, maxLength: 4 }],
    [numbers, { ...digits, minLength: 2 }],
    [digits, { ...numbers, minimum: 2 }],
    [digits, { ...numbers, multipleOf: 2 }],
  ])('checks the type that reads %j from the wire', (before, after) => {
    expect(parameterVerdict({}, query(before), {}, query(after), 'request')).toBe('breaking');
    expect(parameterVerdict({}, query(after), {}, query(before), 'response')).toBe('breaking');
    expect(parameterVerdict({}, query(after), {}, query(before), 'request')).toBe('additive');
  });

  it('does not credit a sender with constraints irrelevant to its own type', () => {
    const pattern = '^true$';
    expect(parameterVerdict({}, query({ ...boolean, pattern }), {}, query({ ...words, pattern }), 'request')).toBe(
      'breaking',
    );
    expect(parameterVerdict({}, query(words), {}, query({ ...boolean, pattern }), 'request')).toBeUndefined();
    expect(
      parameterVerdict({}, query({ ...digits, multipleOf: 2 }), {}, query({ ...numbers, multipleOf: 2 }), 'request'),
    ).toBe('breaking');
  });
});

describe('finite parameter restrictions', () => {
  const query = (schema: unknown) => ({ in: 'query', schema });
  const boolean = { type: 'boolean' };
  const words = { type: 'string', enum: ['true', 'false'] };
  const digits = { type: 'string', enum: ['2', '4'] };
  const numbers = { type: 'integer', enum: [2, 4] };

  it.each([
    [boolean, { ...words, maxLength: 5, minLength: 4 }],
    [digits, { ...numbers, minimum: 2, exclusiveMaximum: 5 }],
    [digits, { ...numbers, multipleOf: 2 }],
    [numbers, { ...digits, maxLength: 1, minLength: 1 }],
    [
      { type: 'string', const: '💡' },
      { type: 'string', enum: ['💡'], maxLength: 1 },
    ],
    [
      { ...words, maxLength: 4 },
      { type: 'string', const: 'true' },
    ],
    [
      { type: 'string', const: 'true' },
      { ...words, pattern: '^true$' },
    ],
  ])('compares the admitted values of %j and %j', (before, after) => {
    expect(parameterVerdict({}, query(before), {}, query(after), 'request')).toBeUndefined();
    expect(parameterVerdict({}, query(after), {}, query(before), 'response')).toBeUndefined();
  });

  it('checks an open string receiver against every sent spelling', () => {
    const fits = query({ type: 'string', maxLength: 5 });
    const narrow = query({ type: 'string', maxLength: 4 });
    expect(parameterVerdict({}, query(boolean), {}, fits, 'request')).toBe('additive');
    expect(parameterVerdict({}, query(boolean), {}, narrow, 'request')).toBe('breaking');
  });

  it('keeps universal assertions on a finite receiver', () => {
    const limited = { ...words, maxLength: 5, not: { const: 'false' } };
    expect(parameterVerdict({}, query(boolean), {}, query(limited), 'request')).toBe('breaking');
  });
});

describe('line terminators in finite query values', () => {
  it.each(['\n', '\r', '\u2028', '\u2029'])('does not let a wildcard cross %j', (separator) => {
    const both = { type: 'string', enum: ['a' + separator + 'b', 'b'] };
    const query = (pattern?: string) => ({ in: 'query', schema: { ...both, pattern } });
    for (const pattern of ['^.*b$', '^a.*$', '^.*$', '^.*b', 'a.*$']) {
      expect(parameterVerdict({}, query(), {}, query(pattern), 'request')).toBe('breaking');
    }
    const first = { ...both, enum: [both.enum[0]] };
    const from = { in: 'query', schema: first };
    for (const pattern of ['^a.*$', 'a.*$']) {
      expect(parameterVerdict({}, from, {}, { ...from, schema: { ...first, pattern } }, 'request')).toBe('breaking');
    }
    expect(parameterVerdict({}, query(), {}, query('.*b$'), 'request')).toBeUndefined();
    expect(parameterVerdict({}, query(), {}, query('b.*$'), 'request')).toBeUndefined();
  });

  it('keeps an unsupported pattern when checking the receiver', () => {
    const schema = { type: 'string', enum: ['abc', '123'] };
    const before = { in: 'query', schema };
    const after = { in: 'query', schema: { ...schema, pattern: '^[a-z]+$' } };
    expect(parameterVerdict({}, before, {}, after, 'request')).toBe('breaking');
    expect(parameterVerdict({}, after, {}, after, 'request')).toBeUndefined();
  });
});
