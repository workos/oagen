import type { FieldChange, ServerChange, VariantChange } from './types.js';

/** Two variants can have the same label, two servers the same URL.
 * Retain the exact pair the differ picked without adding auxiliary keys
 * to the public report or using the position as an approval identity. */
const positions = new WeakMap<ServerChange | VariantChange, { old?: number; new?: number }>();

export function indexed<T extends ServerChange | VariantChange>(change: T, oldIndex?: number, newIndex?: number): T {
  positions.set(change, { old: oldIndex, new: newIndex });
  return change;
}

export function indices(change: ServerChange | VariantChange) {
  return positions.get(change);
}

/** A catch-all can share its name with a property. Keep each side's
 * identity alongside the change without adding it to the diff report. */
export const catchAllFields = new WeakMap<FieldChange, { old: boolean; new: boolean }>();
