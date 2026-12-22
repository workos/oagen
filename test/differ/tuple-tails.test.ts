import { expect, it } from 'vitest';
import type { Model, TypeRef } from '../../src/ir/types.js';
import { diffFields } from '../../src/differ/models.js';

const string = { kind: 'primitive', type: 'string' } as const;
const integer = { kind: 'primitive', type: 'integer' } as const;
function scores(prefixItems: TypeRef[], items: TypeRef | false): Pick<Model, 'fields'> {
  const type: TypeRef = {
    kind: 'array',
    prefixItems,
    ...(items === false ? { closed: true, items: { kind: 'primitive', type: 'unknown' } } : { items }),
  };
  return { fields: [{ name: 'scores', required: true, type }] };
}

it.each(['request', 'response'] as const)('compares a %s tuple position with its former tail type (#981)', (side) => {
  const shorter = scores([string], integer);
  const longer = scores([string, integer], integer);
  const mismatch = scores([string, string], integer);
  const closed = scores([string], false);
  for (const [a, b] of [
    [shorter, longer],
    [longer, shorter],
  ]) {
    expect(diffFields(a, b, side)).toMatchObject([{ kind: 'field-type-changed', classification: 'additive' }]);
  }
  expect(diffFields(shorter, mismatch, side)).toMatchObject([{ classification: 'breaking' }]);
  expect(diffFields(mismatch, shorter, side)).toMatchObject([{ classification: 'breaking' }]);
  const [before, after] = side === 'response' ? [closed, longer] : [longer, closed];
  expect(diffFields(before, after, side)).toMatchObject([{ classification: 'breaking' }]);
});
