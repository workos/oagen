import { describe, expect, it } from 'vitest';
import { contentVerdict } from '../../src/differ/wire-content.js';

const text = { schema: { type: 'string' } };
const count = { schema: { type: 'integer' } };
const before = { 'text/plain': text, 'text/plain; charset=utf-8': count };
const reordered = { 'text/plain; charset=utf-8': count, 'text/plain': text };

describe.each(['request', 'response'] as const)('%s media type order (#982)', (side) => {
  it('pairs identical keys even when several have the same rank', () => {
    expect(contentVerdict({}, before, {}, reordered, side)).toBeUndefined();
    expect(contentVerdict({}, reordered, {}, before, side)).toBeUndefined();
  });

  it('resolves equally specific fallbacks consistently when the exact key is absent', () => {
    const other = { ...before, 'text/plain; charset=utf-16': text };
    expect(contentVerdict({}, before, {}, other, side)).toBe(contentVerdict({}, reordered, {}, other, side));
    expect(contentVerdict({}, other, {}, before, side)).toBe(contentVerdict({}, other, {}, reordered, side));
  });

  it('still compares the schema on each key', () => {
    for (const [key, media] of Object.entries(before)) {
      const changed = { ...reordered, [key]: media === text ? count : text };
      expect(contentVerdict({}, before, {}, changed, side)).toBe('breaking');
    }
  });
});

it.each(['request', 'response'] as const)('matches equivalent charset spellings on a %s', (side) => {
  for (const key of ['text/plain;charset=utf-8', 'text/plain; charset=UTF-8', 'TEXT/PLAIN; CHARSET="utf-8"']) {
    const equivalent = { 'text/plain': text, [key]: count };
    expect(contentVerdict({}, before, {}, equivalent, side)).toBeUndefined();
    expect(contentVerdict({}, equivalent, {}, before, side)).toBeUndefined();
    expect(contentVerdict({}, before, {}, { ...equivalent, [key]: text }, side)).toBe('breaking');
  }
});
