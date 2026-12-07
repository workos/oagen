import { describe, it, expect } from 'vitest';

// Proof for the CI change of #874, on a draft PR that is not for merge.
// This test fails on purpose. The shard that runs this file must fail, and
// the check `test` must fail with it.
describe('the proof that the check `test` fails when a shard fails', () => {
  it('fails on purpose', () => {
    expect(1).toBe(2);
  });
});
