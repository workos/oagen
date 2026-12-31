import { expect, it } from 'vitest';
import { leavesNoItemPosition } from '../../src/utils/schema-rules.js';

it('finds no array position after the evaluated ones at or below maxItems (#1067)', () => {
  expect(leavesNoItemPosition(0)).toBe(true);
  expect(leavesNoItemPosition(1, 1)).toBe(true);
  expect(leavesNoItemPosition(1, 2)).toBe(true);
  expect(leavesNoItemPosition(-1)).toBe(true);
});

it('finds a position above the evaluated ones, and each position with no limit', () => {
  expect(leavesNoItemPosition(1)).toBe(false);
  expect(leavesNoItemPosition(2, 1)).toBe(false);
  expect(leavesNoItemPosition(0.5)).toBe(false);
  expect(leavesNoItemPosition(undefined)).toBe(false);
  expect(leavesNoItemPosition(undefined, 3)).toBe(false);
});
