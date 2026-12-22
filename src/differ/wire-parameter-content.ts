import { declarations, object, type WireObject } from './wire-schema.js';

// A required parameter supplies the entire representation. Drop only the
// schema's outer default, preserving its JSON types and nested defaults.
export function parameterContent(doc: WireObject, content: unknown, required: boolean) {
  if (!required) return content;
  const read = declarations(doc);
  return Object.fromEntries(
    Object.entries(object(content)).map(([media, entry]) => {
      const schema = object(read(object(entry).schema));
      if (schema.default === undefined) return [media, entry];
      const supplied = { ...schema };
      delete supplied.default;
      return [media, { ...object(entry), schema: supplied }];
    }),
  );
}
