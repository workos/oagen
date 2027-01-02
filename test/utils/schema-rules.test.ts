import { describe, expect, it } from 'vitest';
import { constraintSchema, leavesNoItemPosition, withoutUnusedDefaults } from '../../src/utils/schema-rules.js';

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

describe('withoutUnusedDefaults (#1066)', () => {
  const size = { type: 'string', default: 'small' };
  const bare = { type: 'string' };
  function branch(value: unknown) {
    // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema, never a function.
    return { then: value };
  }

  it('removes each default of a rule that only tests a value', () => {
    const rule = {
      ...size,
      properties: { size },
      prefixItems: [size],
      items: size,
      allOf: [size],
      ...branch({ properties: { size } }),
      $defs: { rule0: size },
    };
    expect(withoutUnusedDefaults(rule, 'test')).toEqual({
      ...bare,
      properties: { size: bare },
      prefixItems: [bare],
      items: bare,
      allOf: [bare],
      ...branch({ properties: { size: bare } }),
      $defs: { rule0: bare },
    });
  });

  it('removes the own default of a value that is present, and keeps the default of a value that can be absent', () => {
    const rule = { ...size, properties: { size }, prefixItems: [size] };
    expect(withoutUnusedDefaults(rule, 'present')).toEqual({ ...bare, properties: { size }, prefixItems: [size] });
    expect(withoutUnusedDefaults(rule, 'open')).toEqual(rule);
  });

  it('gives the place of the parent to a keyword that reads the same value', () => {
    const inPlace = (value: unknown) => ({
      allOf: [value],
      anyOf: [value],
      oneOf: [value],
      ...branch(value),
      else: value,
      dependentSchemas: { kind: value },
    });
    expect(withoutUnusedDefaults(inPlace(size), 'present')).toEqual(inPlace(bare));
    expect(withoutUnusedDefaults(inPlace(size), 'open')).toEqual(inPlace(size));
  });

  it.each(['items', 'additionalItems', 'additionalProperties', 'unevaluatedItems', 'unevaluatedProperties'])(
    'reads the schema in %s as a value that is present',
    (keyword) => {
      const rule = { [keyword]: { ...size, properties: { size } } };
      expect(withoutUnusedDefaults(rule, 'open')).toEqual({ [keyword]: { ...bare, properties: { size } } });
    },
  );

  it('reads each patternProperties schema as a value that is present', () => {
    const rule = { patternProperties: { '^x-': size } };
    expect(withoutUnusedDefaults(rule, 'open')).toEqual({ patternProperties: { '^x-': bare } });
  });

  it.each(['not', 'if', 'contains', 'propertyNames'])('reads the schema in %s as a test', (keyword) => {
    const rule = { [keyword]: { ...size, properties: { size } } };
    expect(withoutUnusedDefaults(rule, 'present')).toEqual({ [keyword]: { ...bare, properties: { size: bare } } });
    expect(withoutUnusedDefaults({ properties: { tags: rule } }, 'open')).toEqual({
      properties: { tags: { [keyword]: { ...bare, properties: { size: bare } } } },
    });
  });

  it('reads a contains beside an unevaluatedItems rule as the schema of items that are present', () => {
    const item = { ...size, properties: { size } };
    const kept = { ...bare, properties: { size } };
    const tested = { ...bare, properties: { size: bare } };
    const closed = (rule: unknown) => ({ contains: item, unevaluatedItems: rule });
    for (const rule of [false, bare, {}]) {
      expect(withoutUnusedDefaults(closed(rule), 'present')).toEqual({ contains: kept, unevaluatedItems: rule });
      // The same inside a rule that reads another value.
      expect(withoutUnusedDefaults({ items: closed(rule) }, 'present')).toEqual({
        items: { contains: kept, unevaluatedItems: rule },
      });
    }
    // The rule reads a `contains` of each schema that reads the same array.
    for (const member of [
      { allOf: [{ contains: item }] },
      { anyOf: [{ contains: item }] },
      { oneOf: [{ contains: item }] },
      branch({ contains: item }),
      { else: { contains: item } },
      { dependentSchemas: { kind: { contains: item } } },
      { allOf: [{ allOf: [{ contains: item }] }] },
    ]) {
      const [[keyword, value]] = Object.entries(member);
      const result = withoutUnusedDefaults({ ...member, unevaluatedItems: false }, 'present') as Record<
        string,
        unknown
      >;
      expect(JSON.stringify(result[keyword])).toBe(
        JSON.stringify(value).replaceAll(JSON.stringify(item), JSON.stringify(kept)),
      );
    }
    const target = { $ref: '#/$defs/rule0', unevaluatedItems: false, $defs: { rule0: { contains: item } } };
    expect(withoutUnusedDefaults(target, 'present')).toEqual({ ...target, $defs: { rule0: { contains: kept } } });
    // With no rule, with a rule that accepts each item, below a test, or in another value, it is a test.
    expect(withoutUnusedDefaults({ contains: item }, 'present')).toEqual({ contains: tested });
    expect(withoutUnusedDefaults(closed(true), 'present')).toEqual({ contains: tested, unevaluatedItems: true });
    expect(withoutUnusedDefaults({ not: closed(false) }, 'open')).toEqual({
      not: { contains: tested, unevaluatedItems: false },
    });
    expect(
      withoutUnusedDefaults({ properties: { tags: { contains: item } }, unevaluatedItems: false }, 'present'),
    ).toEqual({ properties: { tags: { contains: tested } }, unevaluatedItems: false });
    expect(withoutUnusedDefaults({ allOf: [{ contains: item }, { unevaluatedItems: false }] }, 'present')).toEqual({
      allOf: [{ contains: tested }, { unevaluatedItems: false }],
    });
  });

  it('keeps the field defaults of a contains in a rule whose parent is not known', () => {
    const item = { ...size, properties: { size } };
    // The parent of a `then` rule can hold the `unevaluatedItems` rule.
    expect(withoutUnusedDefaults({ contains: item }, 'open')).toEqual({
      contains: { ...bare, properties: { size } },
    });
    expect(withoutUnusedDefaults({ allOf: [{ contains: item }] }, 'open')).toEqual({
      allOf: [{ contains: { ...bare, properties: { size } } }],
    });
  });

  it('gives a definition the place of its references', () => {
    const ref = { $ref: '#/$defs/rule0' };
    const tested = { contains: ref, $defs: { rule0: size } };
    expect(withoutUnusedDefaults(tested, 'open')).toEqual({ contains: ref, $defs: { rule0: bare } });
    const present = { ...ref, minLength: 1, $defs: { rule0: { ...size, properties: { size } } } };
    expect(withoutUnusedDefaults(present, 'present')).toEqual({
      ...ref,
      minLength: 1,
      $defs: { rule0: { ...bare, properties: { size } } },
    });
    // The place that keeps the most defaults wins.
    const mixed = { contains: ref, properties: { size: ref }, $defs: { rule0: size } };
    expect(withoutUnusedDefaults(mixed, 'present')).toEqual(mixed);
    const listed = { contains: ref, items: ref, $defs: { rule0: { ...size, properties: { size } } } };
    expect(withoutUnusedDefaults(listed, 'open')).toEqual({
      contains: ref,
      items: ref,
      $defs: { rule0: { ...bare, properties: { size } } },
    });
  });

  it('follows a definition that names itself, and a chain of definitions', () => {
    const node = { $ref: '#/$defs/rule0' };
    const recursive = {
      contains: node,
      $defs: { rule0: { ...size, contains: node, items: { $ref: '#/$defs/rule1' } } },
    };
    expect(withoutUnusedDefaults({ ...recursive, $defs: { ...recursive.$defs, rule1: size } }, 'open')).toEqual({
      contains: node,
      $defs: { rule0: { ...bare, contains: node, items: { $ref: '#/$defs/rule1' } }, rule1: bare },
    });
    // The second reference of a chain has a place that keeps more defaults.
    const chain = {
      not: node,
      properties: { size: { $ref: '#/$defs/rule1' } },
      $defs: { rule0: { allOf: [{ $ref: '#/$defs/rule1' }] }, rule1: size },
    };
    expect(withoutUnusedDefaults(chain, 'open')).toEqual(chain);
  });

  it('keeps a definition whole when a pointer names a place inside it', () => {
    const rule = {
      not: { $ref: '#/$defs/rule0' },
      contains: { $ref: '#/$defs/rule0/properties/size' },
      $defs: { rule0: { ...size, properties: { size } } },
    };
    expect(withoutUnusedDefaults(rule, 'open')).toEqual(rule);
  });

  it('reads a reference that has only a default beside it as the reference alone', () => {
    const schemas: Record<string, unknown> = {
      Size: size,
      Box: { type: 'object', properties: { size: { $ref: '#/components/schemas/Size' } } },
      Node: { type: 'array', default: [], contains: { $ref: '#/components/schemas/Node' } },
      Alias: { $ref: '#/components/schemas/Size' },
      Empty: { default: 1 },
    };
    const lookup = (ref: string) => schemas[ref.split('/').at(-1)!];
    for (const name of Object.keys(schemas)) {
      const $ref = '#/components/schemas/' + name;
      const alone = constraintSchema({ $ref }, lookup, true);
      const beside = constraintSchema({ $ref, default: 'x' }, lookup, true);
      expect(beside).not.toEqual(alone);
      for (const site of ['test', 'present'] as const) {
        expect(withoutUnusedDefaults(beside, site)).toEqual(withoutUnusedDefaults(alone, site));
      }
      // The default beside the reference can apply here, so the two rules stay different.
      expect(withoutUnusedDefaults(beside, 'open')).toEqual(beside);
    }
    // A description beside the reference is not a part of the shape.
    const described = constraintSchema({ $ref: '#/components/schemas/Box', description: 'A box.' }, lookup, true);
    const both = constraintSchema(
      { $ref: '#/components/schemas/Box', description: 'A box.', default: 'x' },
      lookup,
      true,
    );
    expect(withoutUnusedDefaults(both, 'test')).toEqual(withoutUnusedDefaults(described, 'test'));
    // Another keyword beside the reference keeps the reference.
    const limited = constraintSchema({ $ref: '#/components/schemas/Size', default: 'x', minLength: 1 }, lookup, true);
    expect(withoutUnusedDefaults(limited, 'test')).toEqual({
      $ref: '#/$defs/rule0',
      minLength: 1,
      $defs: { rule0: bare },
    });
    // A reference with no target stays as the document wrote it.
    expect(withoutUnusedDefaults({ $ref: '#/$defs/missing', default: 1, $defs: {} }, 'test')).toEqual({
      $ref: '#/$defs/missing',
      $defs: {},
    });
  });

  it('reads a rule that has only a default as the rule that accepts each value', () => {
    const only = { default: 1 };
    // The parser reads `{}` at the top of a rule as `true`.
    expect(withoutUnusedDefaults(only, 'test')).toBe(true);
    expect(withoutUnusedDefaults(only, 'present')).toBe(true);
    expect(withoutUnusedDefaults(only, 'open')).toEqual(only);
    expect(withoutUnusedDefaults({}, 'open')).toBe(true);
    // A schema below the top stays a schema object, as it is with no default.
    expect(withoutUnusedDefaults({ items: only, contains: true, properties: { size: only } }, 'open')).toEqual({
      items: {},
      contains: true,
      properties: { size: only },
    });
    expect(withoutUnusedDefaults({ ...only, $defs: { unused: size } }, 'test')).toEqual({ $defs: { unused: bare } });
  });

  it('gives a definition with no reference the place of the rule', () => {
    const rule = { type: 'string', $defs: { unused: size } };
    expect(withoutUnusedDefaults(rule, 'test')).toEqual({ type: 'string', $defs: { unused: bare } });
    expect(withoutUnusedDefaults(rule, 'open')).toEqual(rule);
  });

  it('reads a default, a const and an enum as data', () => {
    const data = { default: 1, contains: { default: 2 }, properties: { default: { default: 3 } } };
    const rule = { const: data, enum: [data], examples: [data], properties: { default: { default: data } } };
    expect(withoutUnusedDefaults(rule, 'test')).toEqual({
      const: data,
      enum: [data],
      examples: [data],
      properties: { default: {} },
    });
    expect(withoutUnusedDefaults({ default: data, ...rule }, 'open')).toEqual({ default: data, ...rule });
  });

  it.each([true, false, null, undefined, 0, 'x'])('gives %j back as it is', (value) => {
    for (const site of ['test', 'present', 'open'] as const) {
      expect(withoutUnusedDefaults(value, site)).toBe(value);
      expect(withoutUnusedDefaults({ contains: value, allOf: value, properties: value, $defs: value }, site)).toEqual({
        contains: value,
        allOf: value,
        properties: value,
        $defs: value,
      });
    }
  });

  it('gives a list back as it is where a keyword holds one schema', () => {
    const list = [size];
    expect(withoutUnusedDefaults(list, 'test')).toBe(list);
    expect(withoutUnusedDefaults({ items: list, contains: list }, 'test')).toEqual({ items: list, contains: list });
  });

  it('reads a reference that is not a string, or that names no definition, as a keyword with no target', () => {
    for (const $ref of [5, null, '#', '#/$defs/missing', '#/components/schemas/Pet', '#/$defs/']) {
      const rule = { $ref, default: 1, $defs: { rule0: size } };
      expect(withoutUnusedDefaults(rule, 'present')).toEqual({ $ref, $defs: { rule0: bare } });
    }
  });

  it('keeps a name that is a property of each object', () => {
    const named = JSON.parse('{"properties":{"__proto__":{"default":1},"constructor":{"default":2}},"default":3}');
    const result = withoutUnusedDefaults(named, 'test');
    expect(JSON.stringify(result)).toBe('{"properties":{"__proto__":{},"constructor":{}}}');
    const defined = JSON.parse('{"not":{"$ref":"#/$defs/__proto__"},"$defs":{"__proto__":{"default":1}}}');
    expect(JSON.stringify(withoutUnusedDefaults(defined, 'open'))).toBe(
      '{"not":{"$ref":"#/$defs/__proto__"},"$defs":{"__proto__":{}}}',
    );
  });

  it('does not change the rule that it reads', () => {
    const rule = { ...size, items: size, $defs: { rule0: size } };
    const copy = structuredClone(rule);
    withoutUnusedDefaults(rule, 'test');
    expect(rule).toEqual(copy);
  });
});
