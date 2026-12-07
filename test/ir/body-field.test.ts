import { describe, it, expect } from 'vitest';
import { declaredBodyField } from '../../src/ir/body-field.js';
import type { Field, Model, TypeRef } from '../../src/ir/types.js';

/**
 * G28 (follow-up of #822): `declaredBodyField` is the one rule for "the field
 * of a request body that a name refers to". The parser asks it for the type
 * of each member of a group of `x-mutually-exclusive-body-groups`, and the
 * public-client surface asks it when it reads a member again.
 */

const STRING: TypeRef = { kind: 'primitive', type: 'string' };
const INTEGER: TypeRef = { kind: 'primitive', type: 'integer' };
const BOOLEAN: TypeRef = { kind: 'primitive', type: 'boolean' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const union = (...variants: TypeRef[]): TypeRef => ({ kind: 'union', variants });
const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });
const field = (name: string, type: TypeRef, description?: string): Field => ({
  name,
  type,
  required: false,
  ...(description !== undefined ? { description } : {}),
});
const model = (name: string, fields: Field[], variants?: TypeRef[]): Model => ({
  name,
  fields,
  ...(variants ? { variants } : {}),
});
const lookup = (...models: Model[]): Map<string, Model> => new Map(models.map((m) => [m.name, m]));

const Dog = model('Dog', [field('breed', STRING, 'The breed.'), field('size', STRING)]);
const Cat = model('Cat', [field('indoor', BOOLEAN), field('size', INTEGER)]);
const Bird = model('Bird', [field('wings', INTEGER), field('size', BOOLEAN)]);

describe('#g28: declaredBodyField', () => {
  it('gives the field of a body that is one model, with the name of the model', () => {
    const models = lookup(Dog);
    expect(declaredBodyField(ref('Dog'), 'breed', models)).toEqual({ owner: 'Dog', field: Dog.fields[0] });
    // The result holds the field of the model itself, not a copy of it.
    expect(declaredBodyField(ref('Dog'), 'breed', models)?.field).toBe(Dog.fields[0]);
    expect(declaredBodyField(ref('Dog'), 'indoor', models)).toBeUndefined();
  });

  it('gives the field of the last variant of an inline union that declares the name', () => {
    const models = lookup(Dog, Cat, Bird);
    const body = union(ref('Dog'), ref('Cat'));
    expect(declaredBodyField(body, 'size', models)).toEqual({ owner: 'Cat', field: Cat.fields[1] });
    expect(declaredBodyField(body, 'breed', models)).toEqual({ owner: 'Dog', field: Dog.fields[0] });
    expect(declaredBodyField(body, 'wings', models)).toBeUndefined();
    // The other order of the variants gives the other field.
    expect(declaredBodyField(union(ref('Cat'), ref('Dog')), 'size', models)?.owner).toBe('Dog');
  });

  it('reads an anyOf as a oneOf: the keyword does not change the result', () => {
    const models = lookup(Dog, Cat);
    const oneOf: TypeRef = { kind: 'union', variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' };
    const anyOf: TypeRef = { kind: 'union', variants: [ref('Dog'), ref('Cat')], compositionKind: 'anyOf' };
    for (const name of ['breed', 'size', 'indoor', 'ghost']) {
      expect(declaredBodyField(anyOf, name, models)).toEqual(declaredBodyField(oneOf, name, models));
    }
  });

  it('reads a variant that is a union at its place', () => {
    const models = lookup(Dog, Cat, Bird);
    // Dog | (Cat | Bird): `Bird` is the last variant that declares `size`.
    expect(declaredBodyField(union(ref('Dog'), union(ref('Cat'), ref('Bird'))), 'size', models)?.owner).toBe('Bird');
    // (Cat | Bird) | Dog: `Dog` is the last one.
    expect(declaredBodyField(union(union(ref('Cat'), ref('Bird')), ref('Dog')), 'size', models)?.owner).toBe('Dog');
    // Only the inner union declares `wings`.
    expect(declaredBodyField(union(union(ref('Cat'), ref('Bird')), ref('Dog')), 'wings', models)?.owner).toBe('Bird');
  });

  it('reads a union component of $ref variants by its variants', () => {
    const NewPet = model('NewPet', [], [ref('Dog'), ref('Cat')]);
    const models = lookup(Dog, Cat, Bird, NewPet);
    expect(declaredBodyField(ref('NewPet'), 'size', models)).toEqual({ owner: 'Cat', field: Cat.fields[1] });
    expect(declaredBodyField(ref('NewPet'), 'breed', models)?.owner).toBe('Dog');
    expect(declaredBodyField(ref('NewPet'), 'ghost', models)).toBeUndefined();
    // The same component as a variant of an inline union.
    expect(declaredBodyField(union(ref('Bird'), ref('NewPet')), 'size', models)?.owner).toBe('Cat');
    expect(declaredBodyField(union(ref('NewPet'), ref('Bird')), 'size', models)?.owner).toBe('Bird');
  });

  it('gives the own field of a union component that has the field itself', () => {
    // The parser gives a union component with inline variants the properties of each variant as
    // its own fields. An emitter writes the body from those fields.
    const own = field('size', union(STRING, INTEGER));
    const WithBreed = model('NewPetWithBreed', [field('breed', STRING), field('size', STRING)]);
    const WithIndoor = model('NewPetWithIndoor', [field('indoor', BOOLEAN), field('size', INTEGER)]);
    const NewPet = model(
      'NewPet',
      [field('breed', STRING), own, field('indoor', BOOLEAN)],
      [ref('NewPetWithBreed'), ref('NewPetWithIndoor')],
    );
    const models = lookup(NewPet, WithBreed, WithIndoor);
    expect(declaredBodyField(ref('NewPet'), 'size', models)).toEqual({ owner: 'NewPet', field: own });
    expect(declaredBodyField(ref('NewPet'), 'size', models)?.field).toBe(own);
    // A name that the component does not have itself is read from its variants.
    const Partial = model('Partial', [field('breed', STRING)], [ref('NewPetWithBreed'), ref('NewPetWithIndoor')]);
    expect(declaredBodyField(ref('Partial'), 'indoor', lookup(Partial, WithBreed, WithIndoor))?.owner).toBe(
      'NewPetWithIndoor',
    );
  });

  it('reads through a nullable wrapper, around the body and around a variant', () => {
    const models = lookup(Dog, Cat);
    expect(declaredBodyField(nullable(ref('Dog')), 'breed', models)?.owner).toBe('Dog');
    expect(declaredBodyField(nullable(nullable(union(ref('Dog'), ref('Cat')))), 'size', models)?.owner).toBe('Cat');
    expect(declaredBodyField(union(ref('Dog'), nullable(ref('Cat'))), 'size', models)?.owner).toBe('Cat');
  });

  it.each<[string, TypeRef | undefined]>([
    ['no body', undefined],
    ['an array of a model', { kind: 'array', items: ref('Dog') }],
    ['a map of a model', { kind: 'map', valueType: ref('Dog') }],
    ['a primitive', STRING],
    ['an enum', { kind: 'enum', name: 'Size', values: ['s', 'l'] }],
    ['a literal', { kind: 'literal', value: 'dog' }],
    ['a union of primitives', union(STRING, INTEGER)],
    ['a model that the spec does not hold', ref('Ghost')],
    ['a union with no variant', union()],
  ])('gives no field for %s', (_name, body) => {
    expect(declaredBodyField(body, 'breed', lookup(Dog))).toBeUndefined();
  });

  it('skips a variant that has no field, and reads the others', () => {
    const models = lookup(Dog);
    const body = union(STRING, ref('Ghost'), ref('Dog'), { kind: 'array', items: ref('Dog') });
    expect(declaredBodyField(body, 'breed', models)?.owner).toBe('Dog');
  });

  it('ends for a union component that names itself', () => {
    const Loop = model('Loop', [], [ref('Dog'), ref('Loop')]);
    const models = lookup(Dog, Loop);
    expect(declaredBodyField(ref('Loop'), 'breed', models)?.owner).toBe('Dog');
    expect(declaredBodyField(ref('Loop'), 'ghost', models)).toBeUndefined();
    // Only itself.
    const Only = model('Only', [], [ref('Only')]);
    expect(declaredBodyField(ref('Only'), 'breed', lookup(Only))).toBeUndefined();
  });

  it('ends for two union components that name each other', () => {
    const A = model('A', [], [ref('Dog'), ref('B')]);
    const B = model('B', [], [ref('A'), ref('Cat')]);
    const models = lookup(Dog, Cat, A, B);
    // A = Dog | B, and B = A | Cat. From `A`: Dog, then B, which reads Cat last.
    expect(declaredBodyField(ref('A'), 'size', models)?.owner).toBe('Cat');
    // From `B`: A reads Dog (B is on the path), then Cat.
    expect(declaredBodyField(ref('B'), 'size', models)?.owner).toBe('Cat');
    expect(declaredBodyField(ref('B'), 'breed', models)?.owner).toBe('Dog');
    expect(declaredBodyField(ref('A'), 'ghost', models)).toBeUndefined();
  });

  it('reads one component two times when two variants name it', () => {
    // The guard is for a path, not for the walk: `Dog` is in the two variants.
    const Left = model('Left', [], [ref('Dog')]);
    const Right = model('Right', [], [ref('Dog'), ref('Cat')]);
    const models = lookup(Dog, Cat, Left, Right);
    expect(declaredBodyField(union(ref('Right'), ref('Left')), 'size', models)?.owner).toBe('Dog');
    expect(declaredBodyField(union(ref('Left'), ref('Right')), 'size', models)?.owner).toBe('Cat');
  });

  it('gives a field that the model has from a base as a field of the model', () => {
    // The parser puts the fields of each `allOf` member into `fields`.
    const Hound = model('Hound', [{ ...field('legs', INTEGER), inheritedFrom: ref('Animal') }, field('breed', STRING)]);
    const models = lookup(Hound, Cat);
    expect(declaredBodyField(union(ref('Hound'), ref('Cat')), 'legs', models)).toEqual({
      owner: 'Hound',
      field: Hound.fields[0],
    });
  });
});
