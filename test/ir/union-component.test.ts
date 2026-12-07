import { describe, it, expect } from 'vitest';
import { declaresField, unionComponentOf } from '../../src/ir/union-component.js';
import { declaredBodyField } from '../../src/ir/body-field.js';
import type { Field, Model, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up G04 of PR #820: `unionComponentOf` says which models are a union component. A
 * model with `variants` is one, and an alias of such a model is one too. The parser gives an
 * alias (`Alias: { $ref: NewPet }`) a model with no `variants` and with the component as its
 * one base. `toPublicClientSurface` and `declaredBodyField` (#827) ask this one function, so
 * a request body that refers to an alias is the same union for the two.
 */

const ref = (name: string): TypeRef => ({ kind: 'model', name });
const STRING: TypeRef = { kind: 'primitive', type: 'string' };
const INTEGER: TypeRef = { kind: 'primitive', type: 'integer' };
const field = (name: string, type: TypeRef = STRING): Field => ({ name, type, required: false });
const model = (name: string, more: Partial<Model> = {}): Model => ({ name, fields: [], ...more });
const lookup = (...models: Model[]): Map<string, Model> => new Map(models.map((m) => [m.name, m]));

const dog = model('Dog', { fields: [field('kind'), field('breed', INTEGER)] });
const cat = model('Cat', { fields: [field('kind'), field('indoor')] });
const newPet = model('NewPet', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
/** The alias of a union with a discriminator mapping: the parser gives it no field. */
const alias = model('Alias', {
  bases: [ref('NewPet')],
  discriminator: { property: 'kind', mapping: { dog: 'Dog', cat: 'Cat' } },
});
/** The alias of a union without a discriminator mapping: the parser gives it the properties of each variant. */
const flat = model('Flat', { bases: [ref('NewPet')], fields: [field('kind'), field('breed'), field('indoor')] });

describe('#g04: unionComponentOf', () => {
  it('a model with variants is its own union component, with no alias', () => {
    const models = lookup(dog, cat, newPet);
    expect(unionComponentOf('NewPet', models)).toEqual({ union: newPet, variants: newPet.variants, aliases: [] });
  });

  it('an alias is the union component that it names', () => {
    const models = lookup(dog, cat, newPet, alias, flat);
    expect(unionComponentOf('Alias', models)).toEqual({ union: newPet, variants: newPet.variants, aliases: [alias] });
    expect(unionComponentOf('Flat', models)?.union).toBe(newPet);
  });

  it('an alias of an alias is the union component at the end, under a nullable base too', () => {
    const second = model('Second', { bases: [{ kind: 'nullable', inner: ref('Alias') }] });
    const third = model('Third', { bases: [ref('Second')] });
    const models = lookup(dog, cat, newPet, alias, second, third);
    const component = unionComponentOf('Third', models);
    expect(component?.union).toBe(newPet);
    expect(component?.aliases.map((m) => m.name)).toEqual(['Third', 'Second', 'Alias']);
  });

  it.each([
    ['an object model', lookup(dog)],
    ['a model that extends an object model', lookup(dog, model('Terrier', { bases: [ref('Dog')] }))],
    ['a name without a model', lookup(dog)],
  ])('%s is no union component', (_name, models) => {
    for (const name of ['Dog', 'Terrier', 'Missing']) expect(unionComponentOf(name, models)).toBeUndefined();
  });

  it('a model with two bases leads to the union component among them (#g33)', () => {
    const base = model('Base', { fields: [field('id')] });
    const both = model('Both', { bases: [ref('Base'), ref('NewPet')] });
    // Follow-up G33: one base of `Both` leads to a union, so `Both` composes that union.
    expect(unionComponentOf('Both', lookup(dog, cat, newPet, base, both))).toEqual({
      union: newPet,
      variants: newPet.variants,
      aliases: [both],
    });
    // Two bases that lead to two unions give no union.
    const other = model('Other', { variants: [ref('Dog')], compositionKind: 'oneOf' });
    const two = model('Two', { bases: [ref('NewPet'), ref('Other')] });
    expect(unionComponentOf('Two', lookup(dog, cat, newPet, other, two))).toBeUndefined();
  });

  it('a model with a field that no variant declares leads to the union too (#g33)', () => {
    const extended = model('Extended', { bases: [ref('NewPet')], fields: [field('extra')] });
    // Follow-up G33: `Extended` adds `extra` to the union, and a body that names it is the union.
    expect(unionComponentOf('Extended', lookup(dog, cat, newPet, extended))?.union).toBe(newPet);
    // An alias of that model leads to the union through it.
    const outer = model('Outer', { bases: [ref('Extended')] });
    const component = unionComponentOf('Outer', lookup(dog, cat, newPet, extended, outer));
    expect(component?.union).toBe(newPet);
    expect(component?.aliases).toEqual([outer, extended]);
  });

  it('a chain of bases that comes back to itself ends', () => {
    const a = model('A', { bases: [ref('B')] });
    const b = model('B', { bases: [ref('A')] });
    const self = model('Self', { bases: [ref('Self')] });
    const models = lookup(a, b, self);
    expect(unionComponentOf('A', models)).toBeUndefined();
    expect(unionComponentOf('Self', models)).toBeUndefined();
  });

  it('a base that names no model, and a base that is not a model, give no union component', () => {
    const lost = model('Lost', { bases: [ref('Missing')] });
    const odd = model('Odd', { bases: [STRING] });
    expect(unionComponentOf('Lost', lookup(lost))).toBeUndefined();
    expect(unionComponentOf('Odd', lookup(odd))).toBeUndefined();
  });

  it('a union that names its own alias as a variant ends', () => {
    const loop = model('Loop', { variants: [ref('Dog'), ref('W')], compositionKind: 'oneOf' });
    const w = model('W', { bases: [ref('Loop')], fields: [field('kind'), field('breed')] });
    const component = unionComponentOf('W', lookup(dog, loop, w));
    expect(component?.union).toBe(loop);
    expect(component?.aliases).toEqual([w]);
  });
});

describe('#g04: declaresField', () => {
  const read =
    (models: Map<string, Model>) =>
    (name: string): Model | undefined =>
      models.get(name);

  it('reads a union by its variants, not by its own fields', () => {
    // The own `fields` of a union component can hold a field of a variant that left.
    const stale = model('Stale', { variants: [ref('Dog')], compositionKind: 'oneOf', fields: [field('indoor')] });
    const models = lookup(dog, cat, stale);
    expect(declaresField(ref('Stale'), 'breed', read(models), new Set())).toBe(true);
    expect(declaresField(ref('Stale'), 'indoor', read(models), new Set())).toBe(false);
  });

  it('reads each other model by its fields and by its bases', () => {
    const models = lookup(dog, cat, newPet, alias);
    // The alias has no field: the variants of its component declare `indoor`.
    expect(declaresField(ref('Alias'), 'indoor', read(models), new Set())).toBe(true);
    expect(declaresField({ kind: 'nullable', inner: ref('Alias') }, 'breed', read(models), new Set())).toBe(true);
    expect(declaresField(ref('Alias'), 'extra', read(models), new Set())).toBe(false);
    expect(declaresField(STRING, 'breed', read(models), new Set())).toBe(false);
  });

  it('reads an inline union by its variants, and does not read a model two times', () => {
    const loop = model('Loop', { variants: [ref('Loop'), ref('Dog')], compositionKind: 'oneOf' });
    const models = lookup(dog, cat, loop);
    const inline: TypeRef = { kind: 'union', variants: [ref('Cat'), ref('Loop')] };
    expect(declaresField(inline, 'breed', read(models), new Set())).toBe(true);
    expect(declaresField(inline, 'extra', read(models), new Set())).toBe(false);
  });
});

describe('#g04: declaredBodyField reads an alias of a union component by the variants of that component', () => {
  it('the alias of a union with a discriminator mapping has no field: the result is the field of the variant', () => {
    const models = lookup(dog, cat, newPet, alias);
    expect(declaredBodyField(ref('Alias'), 'breed', models)).toEqual({ owner: 'Dog', field: dog.fields[1] });
    expect(declaredBodyField(ref('Alias'), 'indoor', models)).toEqual({ owner: 'Cat', field: cat.fields[1] });
    // The last variant that declares the field, as for the component.
    expect(declaredBodyField(ref('Alias'), 'kind', models)).toEqual(declaredBodyField(ref('NewPet'), 'kind', models));
    expect(declaredBodyField(ref('Alias'), 'extra', models)).toBeUndefined();
  });

  it('the result is the result for the component, under a nullable wrapper and through two aliases too', () => {
    const second = model('Second', { bases: [ref('Alias')] });
    const models = lookup(dog, cat, newPet, alias, second);
    for (const name of ['kind', 'breed', 'indoor', 'extra']) {
      const expected = declaredBodyField(ref('NewPet'), name, models);
      expect(declaredBodyField(ref('Second'), name, models)).toEqual(expected);
      expect(declaredBodyField({ kind: 'nullable', inner: ref('Alias') }, name, models)).toEqual(expected);
    }
  });

  it('an alias that has the field itself gives that field, as each model does', () => {
    // The parser gives the alias of a union without a discriminator mapping the properties of each variant.
    const models = lookup(dog, cat, newPet, flat);
    expect(declaredBodyField(ref('Flat'), 'breed', models)).toEqual({ owner: 'Flat', field: flat.fields[1] });
  });

  it('a model that adds a field to the union has the fields of the variants too (#g33)', () => {
    const extended = model('Extended', { bases: [ref('NewPet')], fields: [field('extra')] });
    const models = lookup(dog, cat, newPet, extended);
    // Follow-up G33: `Extended` composes the union, so a member can name a field of a variant.
    expect(declaredBodyField(ref('Extended'), 'breed', models)).toEqual({ owner: 'Dog', field: dog.fields[1] });
    expect(declaredBodyField(ref('Extended'), 'extra', models)).toEqual({
      owner: 'Extended',
      field: extended.fields[0],
    });
  });

  it('a union that names its own alias as a variant ends', () => {
    const loop = model('Loop', { variants: [ref('Dog'), ref('W')], compositionKind: 'oneOf' });
    const w = model('W', { bases: [ref('Loop')] });
    const models = lookup(dog, loop, w);
    expect(declaredBodyField(ref('W'), 'breed', models)).toEqual({ owner: 'Dog', field: dog.fields[1] });
    expect(declaredBodyField(ref('W'), 'extra', models)).toBeUndefined();
    expect(declaredBodyField(ref('Loop'), 'extra', models)).toBeUndefined();
  });
});
