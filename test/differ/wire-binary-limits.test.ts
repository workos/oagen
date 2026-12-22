import { expect, it } from 'vitest';
import { bodySchemaVerdict } from '../../src/differ/wire-content.js';

const binary = 'application/octet-stream';
const bare = { document: {}, schema: undefined };

it.each(['response', 'string-response'] as const)('compares implicit string limits on a %s', (side) => {
  const limited = { document: {}, schema: { maxLength: 32 } };
  expect(bodySchemaVerdict(bare, limited, binary, side)).toBe('additive');
  expect(bodySchemaVerdict(limited, bare, binary, side)).toBe('breaking');
  const explicit = { document: {}, schema: { type: 'string', maxLength: 32 } };
  expect(bodySchemaVerdict(limited, explicit, binary, side)).toBeUndefined();
});

it.each(['application/pdf', binary])('keeps component enum comparisons consistent for %s and text bodies', (media) => {
  const value = (members: string[]) => ({
    document: { components: { schemas: { File: { type: 'string', enum: members } } } },
    schema: { $ref: '#/components/schemas/File' },
  });
  const a = value(['one']);
  const b = value(['one', 'two']);
  for (const [before, after] of [
    [a, b],
    [b, a],
  ]) {
    expect(bodySchemaVerdict(before, after, media, 'string-response')).toBe(
      bodySchemaVerdict(before, after, 'text/plain', 'string-response'),
    );
  }
  expect(bodySchemaVerdict(a, b, media, 'response')).toBe('breaking');
});
