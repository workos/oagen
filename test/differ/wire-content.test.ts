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
