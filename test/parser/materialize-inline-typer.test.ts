import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Model, TypeRef } from '../../src/ir/types.js';
import {
  createSiblingSites,
  materializeInlineSchema,
  modelFingerprint,
  type InlineModelRegistry,
  type InlineSchemaTyper,
} from '../../src/parser/materialize-inline.js';
import { toPascalCase } from '../../src/utils/naming.js';

/**
 * Follow-up F04 of #814: `materializeInlineSchema` takes the function that
 * types the schema of a site (`MaterializeInlineOptions.typer`). A secondary
 * request body gives the function that types `requestBody`. These tests use
 * a small typer of their own, and pin what each trial does with it.
 */

const str = { kind: 'primitive' as const, type: 'string' as const };
const model = (name: string, field: string): Model => ({
  name,
  fields: [{ name: field, type: str, required: false }],
});
const registryOf = (...models: Model[]): InlineModelRegistry =>
  new Map(models.map((m) => [m.name, { fingerprint: modelFingerprint(m) }]));
const stem = (index: number): string => (index === 0 ? 'body' : `body${index + 1}`);
const names = (models: Model[]): string[] => models.map((m) => m.name);
const schema = { oneOf: [{ type: 'object' }, { type: 'object' }] };

interface Call {
  propertyName: string;
  reserved: string[] | undefined;
}

/**
 * A typer for a union of two variants. The first variant is the root: it has
 * the name that the property cases to. The second one has `<Root>B`, or
 * `<Root>B2` when `<Root>B` is reserved. The union has no `compositionKind`,
 * which `schemaToTypeRef` sets for each `oneOf`.
 */
function unionTyper(calls: Call[] = []): InlineSchemaTyper {
  return (_schema, propertyName, reserved) => {
    calls.push({ propertyName, reserved: reserved && [...reserved].sort() });
    const root = toPascalCase(propertyName);
    const second = reserved?.has(`${root}B`) ? `${root}B2` : `${root}B`;
    const models = [model(root, 'a'), model(second, 'b')];
    const type: TypeRef = {
      kind: 'union',
      variants: [
        { kind: 'model', name: root },
        { kind: 'model', name: second },
      ],
    };
    return { type, models };
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#f04: materializeInlineSchema with a typer', () => {
  it('returns the type of the typer, and registers its models', () => {
    const calls: Call[] = [];
    const registry: InlineModelRegistry = new Map();
    const models: Model[] = [];
    const type = materializeInlineSchema(schema, { stem, registry, models, typer: unionTyper(calls), operation: 'Op' });
    // The type is not the type of a field: a field with this `oneOf` has `compositionKind: 'oneOf'`.
    expect(type).toEqual({
      kind: 'union',
      variants: [
        { kind: 'model', name: 'Body' },
        { kind: 'model', name: 'BodyB' },
      ],
    });
    expect(names(models)).toEqual(['Body', 'BodyB']);
    expect(registry.get('Body')).toEqual({ fingerprint: modelFingerprint(model('Body', 'a')), operation: 'Op' });
    expect(registry.get('BodyB')).toEqual({ fingerprint: modelFingerprint(model('BodyB', 'b')), operation: 'Op' });
    // One trial, and the same trial one more time: the first one is a rehearsal without output.
    expect(calls).toEqual([
      { propertyName: 'body', reserved: undefined },
      { propertyName: 'body', reserved: undefined },
    ]);
  });

  it('types the schema as a field when there is no typer', () => {
    const models: Model[] = [];
    const inline = { oneOf: [{ type: 'string' }, { type: 'integer' }] };
    const type = materializeInlineSchema(inline, { stem, registry: new Map(), models });
    expect(type).toMatchObject({ kind: 'union', compositionKind: 'oneOf' });
    expect(models).toEqual([]);
  });

  it('gives the typer the names that belong to another shape, and keeps the stem when the typer steps', () => {
    const calls: Call[] = [];
    const registry = registryOf(model('BodyB', 'other'));
    const models: Model[] = [];
    const type = materializeInlineSchema(schema, { stem, registry, models, typer: unionTyper(calls) });
    expect(type).toMatchObject({
      variants: [
        { kind: 'model', name: 'Body' },
        { kind: 'model', name: 'BodyB2' },
      ],
    });
    expect(names(models)).toEqual(['Body', 'BodyB2']);
    expect(calls).toEqual([
      { propertyName: 'body', reserved: undefined },
      { propertyName: 'body', reserved: ['BodyB'] },
      { propertyName: 'body', reserved: ['BodyB'] },
    ]);
  });

  it('steps the stem when a reserved name does not move, as for a field', () => {
    const calls: Call[] = [];
    // The root has the name of the property, so only another property name moves it.
    const registry = registryOf(model('Body', 'other'));
    const models: Model[] = [];
    const type = materializeInlineSchema(schema, { stem, registry, models, typer: unionTyper(calls) });
    expect(type).toMatchObject({
      variants: [
        { kind: 'model', name: 'Body2' },
        { kind: 'model', name: 'Body2B' },
      ],
    });
    expect(names(models)).toEqual(['Body2', 'Body2B']);
    expect(calls.map((call) => call.propertyName)).toEqual(['body', 'body', 'body2', 'body2']);
  });

  it('shares a model of the same shape and mints nothing for it', () => {
    const registry = registryOf(model('Body', 'a'), model('BodyB', 'b'));
    const models: Model[] = [];
    const type = materializeInlineSchema(schema, { stem, registry, models, typer: unionTyper() });
    expect(type).toMatchObject({
      variants: [
        { kind: 'model', name: 'Body' },
        { kind: 'model', name: 'BodyB' },
      ],
    });
    expect(models).toEqual([]);
  });

  it('records the stem of the site, and a later site of the same name shares its models', () => {
    const registry: InlineModelRegistry = new Map();
    const siblings = createSiblingSites();
    const first: Model[] = [];
    materializeInlineSchema(schema, { stem, registry, models: first, siblings, typer: unionTyper() });
    expect(siblings.settled).toEqual([{ stem: 'body', renames: [] }]);
    const second: Model[] = [];
    const type = materializeInlineSchema(schema, { stem, registry, models: second, siblings, typer: unionTyper() });
    expect(type).toMatchObject({ variants: [{ name: 'Body' }, { name: 'BodyB' }] });
    expect(second).toEqual([]);
    expect(siblings.settled).toEqual([{ stem: 'body', renames: [] }]);
  });

  it('renames a model that no reserved name and no stem moves, and rewrites the type of the typer', () => {
    // `Circle` does not come from the property name, and this typer does not step around it.
    const fixed: InlineSchemaTyper = (_schema, propertyName) => {
      const root = toPascalCase(propertyName);
      const models: Model[] = [
        { name: root, fields: [{ name: 'shape', type: { kind: 'model', name: 'Circle' }, required: false }] },
        model('Circle', 'radius'),
      ];
      return { type: { kind: 'model', name: root }, models };
    };
    const registry = registryOf(model('Circle', 'diameter'));
    const models: Model[] = [];
    const type = materializeInlineSchema(schema, { stem, registry, models, typer: fixed });
    expect(type).toEqual({ kind: 'model', name: 'Body' });
    expect(names(models)).toEqual(['Body', 'BodyCircle']);
    expect(models[0].fields[0].type).toEqual({ kind: 'model', name: 'BodyCircle' });
  });

  it('reads the members of an enum site from the typer, so a later site with the same members shares the stem', () => {
    const members =
      (values: string[]): InlineSchemaTyper =>
      (_schema, propertyName) => ({
        type: { kind: 'enum', name: toPascalCase(propertyName), values },
        models: [],
      });
    const registry: InlineModelRegistry = new Map();
    const siblings = createSiblingSites();
    const byCode =
      (code: number) =>
      (index: number): string =>
        index === 0 ? `body${code}` : `body${code}No${index + 1}`;
    const options = { registry, siblings, siblingsFirst: true };
    const first = materializeInlineSchema(
      {},
      { ...options, stem: byCode(201), models: [], typer: members(['a', 'b']) },
    );
    expect(first).toMatchObject({ kind: 'enum', name: 'Body201' });
    // The same members: the stem of the first site. Other members: the stem of its own.
    const same = materializeInlineSchema({}, { ...options, stem: byCode(202), models: [], typer: members(['a', 'b']) });
    expect(same).toMatchObject({ kind: 'enum', name: 'Body201' });
    const other = materializeInlineSchema({}, { ...options, stem: byCode(203), models: [], typer: members(['c']) });
    expect(other).toMatchObject({ kind: 'enum', name: 'Body203' });
  });
  it('gives a warning of the typer one time, for the trial that it keeps', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls: Call[] = [];
    const inner = unionTyper(calls);
    const loud: InlineSchemaTyper = (given, propertyName, reserved) => {
      console.warn(`typed under ${propertyName}`);
      return inner(given, propertyName, reserved);
    };
    // Three trials: `body`, `body` with a reserved name, `body2`.
    const registry = registryOf(model('Body', 'other'));
    const type = materializeInlineSchema(schema, { stem, registry, models: [], typer: loud });
    expect(type).toMatchObject({ variants: [{ name: 'Body2' }, { name: 'Body2B' }] });
    expect(warn.mock.calls).toEqual([['typed under body2']]);
    // Each trial is a rehearsal, and the trial that the loop keeps runs one more time.
    expect(calls.map((call) => call.propertyName)).toEqual(['body', 'body', 'body2', 'body2']);
  });

  it('prints each warning of a site without a typer as before: one time for each trial', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registry = registryOf(model('Body', 'other'));
    const inline = { type: 'object', properties: { a: { type: 'string' }, weird: { oneOf: [] } } };
    const type = materializeInlineSchema(inline, { stem, registry, models: [] });
    expect(type).toEqual({ kind: 'model', name: 'Body2' });
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      '[oagen] Warning: Unknown schema shape treated as unknown (context: weird)',
      '[oagen] Warning: Unknown schema shape treated as unknown (context: weird)',
      '[oagen] Warning: Unknown schema shape treated as unknown (context: weird)',
    ]);
  });
});
