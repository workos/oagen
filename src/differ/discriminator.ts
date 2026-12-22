import { discriminatorComponents } from '../ir/declared-schema.js';
import type { Model, ModelRef } from '../ir/types.js';
import { completeMapping } from '../utils/discriminator.js';

/** Read the parser's explicit, pinned and implicit values together (#949). */
export function effectiveDiscriminator(discriminator: Model['discriminator']): Model['discriminator'] {
  if (!discriminator) return undefined;
  const { property, mapping } = discriminator;
  const components = discriminatorComponents.get(mapping);
  if (!components) return discriminator;
  const explicit = new Map(
    Object.entries(mapping).map(([value, name]) => [value, components.targets.get(name) ?? name]),
  );
  const defaults: [string, string][] = [];
  for (const [i, value] of components.defaults.entries()) {
    if (value === undefined) continue;
    let variant = components.variants[i];
    while (variant.kind === 'nullable') variant = variant.inner;
    if (variant.kind === 'model') defaults.push([value, variant.name]);
  }
  return { property, mapping: Object.fromEntries(completeMapping(explicit, defaults)) };
}

/** The same dispatch property and values, with targets compared by name or shape. */
export function matchingDiscriminators(
  before: Model['discriminator'],
  after: Model['discriminator'],
  match: (a: ModelRef, b: ModelRef) => boolean,
): boolean {
  const a = effectiveDiscriminator(before);
  const b = effectiveDiscriminator(after);
  if (!a || !b) return a === b;
  if (a.property !== b.property) return false;
  const keys = Object.keys(a.mapping);
  return (
    keys.length === Object.keys(b.mapping).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b.mapping, key) &&
        match({ kind: 'model', name: a.mapping[key] }, { kind: 'model', name: b.mapping[key] }),
    )
  );
}
