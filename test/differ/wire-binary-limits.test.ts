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

// Follow-up of #1077: the null marker of a byte string says nothing.
it.each(['application/pdf', binary])('keeps the named enum rule for a nullable enum under %s', (media) => {
  const file = (schema: object) => ({
    document: { openapi: '3.0.3', components: { schemas: { File: schema } } },
    schema: { $ref: '#/components/schemas/File' },
  });
  // The two versions have the same marker, so the references stay.
  const a = file({ type: 'string', nullable: true, enum: ['one', null] });
  const b = file({ type: 'string', nullable: true, enum: ['one', 'two', null] });
  for (const [before, after] of [
    [a, b],
    [b, a],
  ]) {
    expect(bodySchemaVerdict(before, after, media, 'string-response')).toBe(
      bodySchemaVerdict(before, after, 'text/plain', 'string-response'),
    );
  }
  expect(bodySchemaVerdict(a, b, media, 'response')).toBe('breaking');
  // The marker alone is no change, in each spelling.
  const plain = file({ type: 'string', enum: ['one'] });
  for (const nullable of [
    a,
    file({ type: ['string', 'null'], enum: ['one', null] }),
    file({ type: 'string', nullable: true, enum: ['one'] }),
    file({ enum: ['one', null] }),
  ]) {
    for (const side of ['response', 'string-response', 'request'] as const) {
      expect(bodySchemaVerdict(plain, nullable, media, side)).toBeUndefined();
      expect(bodySchemaVerdict(nullable, plain, media, side)).toBeUndefined();
      expect(bodySchemaVerdict(a, nullable, media, side)).toBeUndefined();
    }
  }
});
