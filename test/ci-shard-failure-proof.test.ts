import { describe, it, expect } from 'vitest';

// Proof for the CI change of #874, on a draft PR that is not for merge.
// The test passes, and the file has a type error on purpose. The typecheck
// must fail, each shard must pass, and the check `test` must fail.
describe('the proof that the check `test` fails when the typecheck fails', () => {
  it('passes, with a type error in the file', () => {
    const value: number = 'text';
    expect(value).toBe('text');
  });
});
