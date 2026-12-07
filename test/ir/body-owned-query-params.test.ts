import { describe, it, expect } from 'vitest';
import { CATCH_ALL_FIELD_DESCRIPTION, isCatchAllField, sharedBodyFieldNames } from '../../src/ir/body-field.js';
import {
  BODY_CARRYING_METHODS,
  bodyOwnedQueryParamNames,
  documentQueryParams,
  groupedParameterNames,
  queryParamLists,
  settleQueryParamOrder,
  splitQueryParams,
} from '../../src/ir/body-owned-query-params.js';
import type { Field, HttpMethod, Model, Operation, Parameter, ParameterGroup, TypeRef } from '../../src/ir/types.js';

/**
 * G30 (follow-up of #822): one rule says which query parameters the request
 * body of an operation owns, and one key holds the order of the query
 * parameters of the document (`Operation.queryParamOrder`). The parser asks
 * the functions of `ir/body-owned-query-params.ts` when it reads an
 * operation, and the public-client surface asks them when it narrows a body.
 *
 * Before, the parser read the schema of the body and the surface read the
 * models, and the two lists did not hold the place of a parameter in the
 * document.
 */

const STRING: TypeRef = { kind: 'primitive', type: 'string' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const union = (...variants: TypeRef[]): TypeRef => ({ kind: 'union', variants });
const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });
const field = (name: string, type: TypeRef = STRING): Field => ({ name, type, required: false });
const model = (name: string, fields: string[], more: Partial<Model> = {}): Model => ({
  name,
  fields: fields.map((f) => field(f)),
  ...more,
});
const lookup = (...models: Model[]): Map<string, Model> => new Map(models.map((m) => [m.name, m]));
const param = (name: string): Parameter => ({ name, type: STRING, required: false });
const sorted = (names: Set<string>): string[] => [...names].sort();

const Dog = model('Dog', ['name', 'breed']);
const Cat = model('Cat', ['name', 'indoor']);
const Bird = model('Bird', ['wings']);
const MODELS = lookup(Dog, Cat, Bird);

function operation(more: Partial<Operation> = {}): Operation {
  return {
    name: 'createPet',
    httpMethod: 'post',
    path: '/pets',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
    ...more,
  };
}

describe('#g30: sharedBodyFieldNames', () => {
  it('gives each field of a body that is one model', () => {
    expect(sorted(sharedBodyFieldNames(ref('Dog'), MODELS))).toEqual(['breed', 'name']);
  });

  it('gives the names that each variant of an inline union has', () => {
    expect(sorted(sharedBodyFieldNames(union(ref('Dog'), ref('Cat')), MODELS))).toEqual(['name']);
    expect(sorted(sharedBodyFieldNames(union(ref('Dog')), MODELS))).toEqual(['breed', 'name']);
    expect(sorted(sharedBodyFieldNames(union(ref('Dog'), ref('Bird')), MODELS))).toEqual([]);
    expect(sorted(sharedBodyFieldNames(union(), MODELS))).toEqual([]);
  });

  it('reads an anyOf as a oneOf: the keyword does not change the result', () => {
    const variants = [ref('Dog'), ref('Cat')];
    const oneOf: TypeRef = { kind: 'union', variants, compositionKind: 'oneOf' };
    const anyOf: TypeRef = { kind: 'union', variants, compositionKind: 'anyOf' };
    expect(sharedBodyFieldNames(anyOf, MODELS)).toEqual(sharedBodyFieldNames(oneOf, MODELS));
  });

  it('reads a union component by its variants, and not by its own fields', () => {
    // The parser gives a union component with inline variants the properties of each variant.
    const NewPet = model('NewPet', ['name', 'breed', 'indoor'], { variants: [ref('Dog'), ref('Cat')] });
    const models = lookup(Dog, Cat, NewPet);
    expect(sorted(sharedBodyFieldNames(ref('NewPet'), models))).toEqual(['name']);
    // The variants of the component are read at the place of the component in a union.
    expect(sorted(sharedBodyFieldNames(union(ref('NewPet'), ref('Dog')), models))).toEqual(['name']);
    const OnlyDog = model('OnlyDog', ['name', 'breed', 'indoor'], { variants: [ref('Dog')] });
    expect(sorted(sharedBodyFieldNames(ref('OnlyDog'), lookup(Dog, OnlyDog)))).toEqual(['breed', 'name']);
  });

  it('reads an alias of a union component by the variants of that component', () => {
    // `Alias: { $ref: NewPet }` is a model of its own, with `NewPet` as its one base and with
    // the properties of the variants as its fields (`unionComponentOf`).
    const NewPet = model('NewPet', [], { variants: [ref('Dog'), ref('Cat')] });
    const Alias = model('Alias', ['name', 'breed', 'indoor'], { bases: [ref('NewPet')] });
    const AliasAlias = model('AliasAlias', ['name', 'breed', 'indoor'], { bases: [ref('Alias')] });
    const models = lookup(Dog, Cat, NewPet, Alias, AliasAlias);
    expect(sorted(sharedBodyFieldNames(ref('Alias'), models))).toEqual(['name']);
    expect(sorted(sharedBodyFieldNames(ref('AliasAlias'), models))).toEqual(['name']);
    // A narrowed component gives its alias the names of the variants that stay. The alias of
    // such a component holds the properties of those variants only.
    const narrowedAlias = model('Alias', ['name', 'breed'], { bases: [ref('NewPet')] });
    const narrowed = lookup(Dog, Cat, { ...NewPet, variants: [ref('Dog')] }, narrowedAlias);
    expect(sorted(sharedBodyFieldNames(ref('Alias'), narrowed))).toEqual(['breed', 'name']);
    // A model that adds a field to the union is not an alias: it is read by its own fields.
    const More = model('More', ['name', 'breed', 'indoor', 'extra'], { bases: [ref('NewPet')] });
    expect(sorted(sharedBodyFieldNames(ref('More'), lookup(Dog, Cat, NewPet, More)))).toEqual([
      'breed',
      'extra',
      'indoor',
      'name',
    ]);
    // An alias of a union that names the alias ends.
    const Loop = model('Loop', [], { variants: [ref('LoopAlias'), ref('Dog')] });
    const LoopAlias = model('LoopAlias', [], { bases: [ref('Loop')] });
    expect(sorted(sharedBodyFieldNames(ref('LoopAlias'), lookup(Dog, Loop, LoopAlias)))).toEqual([]);
  });

  it('gives each field of a model that holds the fields of each branch of a oneOf', () => {
    // `NewUser: { allOf: [Pet, { oneOf: [{ password }, { hash }] }] }` is one model in the IR.
    const NewUser = model('NewUser', ['id', 'password', 'hash']);
    expect(sorted(sharedBodyFieldNames(ref('NewUser'), lookup(NewUser)))).toEqual(['hash', 'id', 'password']);
  });

  it('gives the own fields of a model that dispatches on a discriminator, and the names that each mapped model has', () => {
    const Shape = model('Shape', ['id'], {
      discriminator: { property: 'kind', mapping: { a: 'ShapeA', b: 'ShapeB' } },
    });
    const ShapeA = model('ShapeA', ['id', 'kind', 'z', 'breed']);
    const ShapeB = model('ShapeB', ['id', 'kind', 'z', 'indoor']);
    expect(sorted(sharedBodyFieldNames(ref('Shape'), lookup(Shape, ShapeA, ShapeB)))).toEqual(['id', 'kind', 'z']);
    // A mapped model does not always hold the fields of the model that dispatches.
    const KindA = model('KindA', ['kind', 'z']);
    const KindB = model('KindB', ['kind', 'z', 'indoor']);
    const Refs = model('Refs', ['id'], { discriminator: { property: 'kind', mapping: { a: 'KindA', b: 'KindB' } } });
    expect(sorted(sharedBodyFieldNames(ref('Refs'), lookup(Refs, KindA, KindB)))).toEqual(['id', 'kind', 'z']);
    // A discriminator beside `variants` is the discriminator of a union component.
    const Both = model('Both', ['ghost'], {
      variants: [ref('KindA'), ref('KindB')],
      discriminator: { property: 'kind', mapping: { a: 'KindA', b: 'KindB' } },
    });
    expect(sorted(sharedBodyFieldNames(ref('Both'), lookup(Both, KindA, KindB)))).toEqual(['kind', 'z']);
  });

  it('does not read the field that holds the values of `additionalProperties` as a named field', () => {
    // `Extra: { properties: { breed }, additionalProperties: { type: 'string' } }`. The parser
    // gives such a model a last field `additionalProperties` with a map type and a doc text of
    // its own (`Model.fields`, `CATCH_ALL_FIELD_DESCRIPTION`).
    const map: TypeRef = { kind: 'map', valueType: STRING };
    const catchAll: Field = { ...field('additionalProperties', map), description: CATCH_ALL_FIELD_DESCRIPTION };
    expect(isCatchAllField(catchAll)).toBe(true);
    const Extra: Model = { name: 'Extra', fields: [field('breed'), catchAll] };
    expect(sorted(sharedBodyFieldNames(ref('Extra'), lookup(Extra)))).toEqual(['breed']);
    // A model has the field through `allOf` at another place.
    const More: Model = { name: 'More', fields: [catchAll, field('name')] };
    expect(sorted(sharedBodyFieldNames(ref('More'), lookup(More)))).toEqual(['name']);
  });

  it('reads a property named `additionalProperties` as a field, also when it is a map', () => {
    // `properties: { additionalProperties: { type: 'object', additionalProperties: { type: 'string' } } }`
    // is a property of the document. Only the doc text tells it from the field of the keyword.
    const map: TypeRef = { kind: 'map', valueType: STRING };
    const property = field('additionalProperties', map);
    expect(isCatchAllField(property)).toBe(false);
    expect(isCatchAllField({ ...property, description: 'The other properties of the pet.' })).toBe(false);
    expect(isCatchAllField({ ...field('additionalProperties'), description: CATCH_ALL_FIELD_DESCRIPTION })).toBe(false);
    expect(isCatchAllField({ ...field('extra', map), description: CATCH_ALL_FIELD_DESCRIPTION })).toBe(false);
    const Named: Model = { name: 'Named', fields: [property, field('breed')] };
    expect(sorted(sharedBodyFieldNames(ref('Named'), lookup(Named)))).toEqual(['additionalProperties', 'breed']);
    const Text: Model = { name: 'Text', fields: [field('additionalProperties'), field('breed')] };
    expect(sorted(sharedBodyFieldNames(ref('Text'), lookup(Text)))).toEqual(['additionalProperties', 'breed']);
    // A model with the property and the keyword has the two fields, and the property gives the name.
    const catchAll: Field = { ...field('additionalProperties', map), description: CATCH_ALL_FIELD_DESCRIPTION };
    const Both: Model = { name: 'Both', fields: [property, field('breed'), catchAll] };
    expect(sorted(sharedBodyFieldNames(ref('Both'), lookup(Both)))).toEqual(['additionalProperties', 'breed']);
  });

  it('reads a nullable wrapper as the type that it wraps', () => {
    expect(sharedBodyFieldNames(nullable(ref('Dog')), MODELS)).toEqual(sharedBodyFieldNames(ref('Dog'), MODELS));
    const body = union(ref('Dog'), ref('Cat'));
    expect(sharedBodyFieldNames(nullable(body), MODELS)).toEqual(sharedBodyFieldNames(body, MODELS));
    expect(sorted(sharedBodyFieldNames(union(nullable(ref('Dog')), ref('Cat')), MODELS))).toEqual(['name']);
  });

  it.each<[string, TypeRef | undefined]>([
    ['no body', undefined],
    ['an array', { kind: 'array', items: ref('Dog') }],
    ['a map', { kind: 'map', valueType: ref('Dog') }],
    ['a primitive', STRING],
    ['an enum', { kind: 'enum', name: 'Mood', values: ['up'] }],
    ['a union with a variant that is not a model', union(ref('Dog'), STRING)],
  ])('gives no name for %s', (_name, body) => {
    expect(sorted(sharedBodyFieldNames(body, MODELS))).toEqual([]);
  });

  it('reads a model that the models do not hold as a model without a field', () => {
    expect(sorted(sharedBodyFieldNames(ref('Ghost'), MODELS))).toEqual([]);
    expect(sorted(sharedBodyFieldNames(nullable(ref('Ghost')), MODELS))).toEqual([]);
    // A value of the union can be a value of `Ghost`, so no name is in each variant.
    expect(sorted(sharedBodyFieldNames(union(ref('Dog'), ref('Ghost')), MODELS))).toEqual([]);
    const NewPet = model('NewPet', [], { variants: [ref('Dog'), ref('Ghost')] });
    expect(sorted(sharedBodyFieldNames(ref('NewPet'), lookup(Dog, NewPet)))).toEqual([]);
    // The own fields of a model that dispatches stay.
    const Shape = model('Shape', ['id'], { discriminator: { property: 'kind', mapping: { a: 'Ghost' } } });
    expect(sorted(sharedBodyFieldNames(ref('Shape'), lookup(Shape)))).toEqual(['id']);
  });

  it('ends for a union that names itself, and gives no name through the model that it is in', () => {
    // `Self: { oneOf: [Self, Dog] }`. The variant `Self` gives no name, so no name is in each variant.
    const Self = model('Self', [], { variants: [ref('Self'), ref('Dog')] });
    expect(sorted(sharedBodyFieldNames(ref('Self'), lookup(Self, Dog)))).toEqual([]);
    const A = model('A', [], { variants: [ref('B'), ref('Dog')] });
    const B = model('B', [], { variants: [ref('A'), ref('Dog')] });
    expect(sorted(sharedBodyFieldNames(ref('A'), lookup(A, B, Dog)))).toEqual([]);
    // One component at two places of a union is read at each place.
    const Pair = model('Pair', [], { variants: [ref('Dog')] });
    expect(sorted(sharedBodyFieldNames(union(ref('Pair'), ref('Pair')), lookup(Pair, Dog)))).toEqual(['breed', 'name']);
    const Loop = model('Loop', ['id'], { discriminator: { property: 'kind', mapping: { a: 'Loop' } } });
    expect(sorted(sharedBodyFieldNames(ref('Loop'), lookup(Loop)))).toEqual(['id']);
  });

  it('does not change the models, and gives a set of its own each time', () => {
    const before = JSON.stringify([...MODELS]);
    const first = sharedBodyFieldNames(union(ref('Dog')), MODELS);
    first.add('ghost');
    expect(sorted(sharedBodyFieldNames(union(ref('Dog')), MODELS))).toEqual(['breed', 'name']);
    expect(JSON.stringify([...MODELS])).toBe(before);
  });
});

describe('#g30: bodyOwnedQueryParamNames', () => {
  const body = union(ref('Dog'), ref('Cat'));

  it.each([...BODY_CARRYING_METHODS])('gives the names that each value of the body has, on a %s', (httpMethod) => {
    expect(sorted(bodyOwnedQueryParamNames(operation({ httpMethod, requestBody: body }), MODELS))).toEqual(['name']);
    expect(sorted(bodyOwnedQueryParamNames(operation({ httpMethod, requestBody: ref('Dog') }), MODELS))).toEqual([
      'breed',
      'name',
    ]);
  });

  it('holds the three methods that send a body', () => {
    expect([...BODY_CARRYING_METHODS].sort()).toEqual(['patch', 'post', 'put']);
  });

  it.each<HttpMethod>(['get', 'delete', 'head', 'options', 'trace'])('gives no name on a %s', (httpMethod) => {
    expect(sorted(bodyOwnedQueryParamNames(operation({ httpMethod, requestBody: ref('Dog') }), MODELS))).toEqual([]);
    // The method gives the answer, so the models are not read.
    expect(sorted(bodyOwnedQueryParamNames(operation({ httpMethod, requestBody: ref('Ghost') }), MODELS))).toEqual([]);
  });

  it('does not give a name that a group of parameters has', () => {
    const name = param('name');
    const lookupGroup: ParameterGroup = {
      name: 'lookup',
      kind: 'parameter',
      optional: true,
      variants: [{ name: 'by_name', parameters: [name] }],
    };
    const petGroup: ParameterGroup = {
      name: 'pet',
      kind: 'body',
      optional: true,
      variants: [{ name: 'dog', parameters: [param('breed')] }],
    };
    const op = operation({ requestBody: ref('Dog'), queryParams: [name], parameterGroups: [lookupGroup, petGroup] });
    // `breed` is a member of a body group: a field of the body, and not a parameter in a group.
    expect(sorted(bodyOwnedQueryParamNames(op, MODELS))).toEqual(['breed']);
  });

  it('gives no name for an operation without a body, and for a body whose model is not there', () => {
    expect(sorted(bodyOwnedQueryParamNames(operation(), MODELS))).toEqual([]);
    expect(sorted(bodyOwnedQueryParamNames(operation({ requestBody: ref('Ghost') }), MODELS))).toEqual([]);
  });
});

describe('#g30: groupedParameterNames', () => {
  const group = (kind: ParameterGroup['kind'] | undefined, members: Parameter[]): ParameterGroup => ({
    name: 'lookup',
    ...(kind === undefined ? {} : { kind }),
    optional: true,
    variants: [{ name: 'by', parameters: members }],
  });

  it('gives the members of a group of parameters, and not those of a body group', () => {
    const q = param('q');
    const op = operation({
      queryParams: [q],
      parameterGroups: [group('parameter', [q, param('id')]), group('body', [param('breed')])],
    });
    expect(sorted(groupedParameterNames(op))).toEqual(['id', 'q']);
    expect(sorted(groupedParameterNames(JSON.parse(JSON.stringify(op)) as Operation))).toEqual(['id', 'q']);
  });

  it('reads the objects of a group without a kind, as `isBodyGroupMember` does', () => {
    const q = param('q');
    const op = operation({ queryParams: [q], parameterGroups: [group(undefined, [q, param('breed')])] });
    expect(sorted(groupedParameterNames(op))).toEqual(['q']);
  });

  it('gives no name for an operation without a group', () => {
    expect(sorted(groupedParameterNames(operation()))).toEqual([]);
  });
});

describe('#g30: documentQueryParams', () => {
  const [q, name, z, breed] = ['q', 'name', 'z', 'breed'].map(param);

  it('gives the parameters of the two lists in the order of the key', () => {
    const op = operation({
      queryParams: [q, z],
      bodyOwnedQueryParams: [name, breed],
      queryParamOrder: ['breed', 'q', 'name', 'z'],
    });
    expect(documentQueryParams(op)).toEqual([breed, q, name, z]);
    expect(documentQueryParams(op)[0]).toBe(breed);
  });

  it('gives `queryParams` and then `bodyOwnedQueryParams` for an operation without the key', () => {
    expect(documentQueryParams(operation({ queryParams: [q, z], bodyOwnedQueryParams: [name] }))).toEqual([q, z, name]);
    expect(documentQueryParams(operation({ queryParams: [q, z] }))).toEqual([q, z]);
    expect(documentQueryParams(operation({ bodyOwnedQueryParams: [name, q] }))).toEqual([name, q]);
    expect(documentQueryParams(operation())).toEqual([]);
  });

  it('puts a parameter whose name is not in the key after the others, and reads no name that no list has', () => {
    const op = operation({
      queryParams: [q, z],
      bodyOwnedQueryParams: [name, breed],
      queryParamOrder: ['ghost', 'name', 'q'],
    });
    expect(documentQueryParams(op).map((p) => p.name)).toEqual(['name', 'q', 'z', 'breed']);
  });

  it('does not change the lists of the operation', () => {
    const op = operation({ queryParams: [q, z], bodyOwnedQueryParams: [name], queryParamOrder: ['name', 'z', 'q'] });
    const before = JSON.stringify(op);
    expect(documentQueryParams(op).map((p) => p.name)).toEqual(['name', 'z', 'q']);
    expect(JSON.stringify(op)).toBe(before);
  });
});

describe('#g30: queryParamLists', () => {
  const all = ['q', 'name', 'z', 'breed'].map(param);
  const owns =
    (...names: string[]) =>
    (p: Parameter) =>
      names.includes(p.name);

  it('gives the two lists in the order of the document, with the key', () => {
    expect(queryParamLists(all, owns('name', 'breed'))).toEqual({
      queryParams: [all[0], all[2]],
      bodyOwnedQueryParams: [all[1], all[3]],
      queryParamOrder: ['q', 'name', 'z', 'breed'],
    });
  });

  it('gives no key, and no list of the body, when the body owns no parameter', () => {
    const lists = queryParamLists(all, owns());
    expect(lists).toEqual({ queryParams: all });
    expect(Object.keys(lists)).toEqual(['queryParams']);
  });

  it('gives no key when the body owns each parameter', () => {
    const lists = queryParamLists(all, () => true);
    expect(lists).toEqual({ queryParams: [], bodyOwnedQueryParams: all });
    expect(Object.keys(lists)).toEqual(['queryParams', 'bodyOwnedQueryParams']);
  });

  it('gives an empty list for an operation without a query parameter', () => {
    expect(queryParamLists([], () => true)).toEqual({ queryParams: [] });
  });
});

describe('#g30: settleQueryParamOrder', () => {
  const [q, secret, name] = ['q', 'secret', 'name'].map(param);

  it('gives the operation itself when the key has the names of the two lists', () => {
    const op = operation({
      queryParams: [q],
      bodyOwnedQueryParams: [secret, name],
      queryParamOrder: ['q', 'secret', 'name'],
    });
    expect(settleQueryParamOrder(op)).toBe(op);
    const none = operation({ queryParams: [q, name] });
    expect(settleQueryParamOrder(none)).toBe(none);
  });

  it('takes a name that no list has out of the key', () => {
    // A reader removed the parameter `secret` from `bodyOwnedQueryParams`.
    const op = operation({ queryParams: [q], bodyOwnedQueryParams: [name], queryParamOrder: ['q', 'secret', 'name'] });
    const next = settleQueryParamOrder(op);
    expect(next.queryParamOrder).toEqual(['q', 'name']);
    expect(next.queryParams).toBe(op.queryParams);
    expect(next.bodyOwnedQueryParams).toBe(op.bodyOwnedQueryParams);
    expect(op.queryParamOrder).toEqual(['q', 'secret', 'name']);
  });

  it('removes the key when one of the two lists is empty', () => {
    const noBody = settleQueryParamOrder(
      operation({ queryParams: [q, name], bodyOwnedQueryParams: undefined, queryParamOrder: ['q', 'secret', 'name'] }),
    );
    expect('queryParamOrder' in noBody).toBe(false);
    expect(noBody.queryParams).toEqual([q, name]);
    const noQuery = settleQueryParamOrder(
      operation({ queryParams: [], bodyOwnedQueryParams: [secret], queryParamOrder: ['q', 'secret'] }),
    );
    expect('queryParamOrder' in noQuery).toBe(false);
    expect(noQuery.bodyOwnedQueryParams).toEqual([secret]);
  });

  it('gives an operation without the key no key', () => {
    // An IR of an older version of the parser: the two lists have no trace of the order of the document.
    const op = operation({ queryParams: [q], bodyOwnedQueryParams: [name] });
    expect(settleQueryParamOrder(op)).toBe(op);
  });

  it('keeps the key at its place among the keys', () => {
    const op: Operation = {
      name: 'createPet',
      httpMethod: 'post',
      path: '/pets',
      pathParams: [],
      queryParams: [q],
      bodyOwnedQueryParams: [name],
      queryParamOrder: ['q', 'secret', 'name'],
      headerParams: [],
      response: { kind: 'primitive', type: 'unknown' },
      errors: [],
      injectIdempotencyKey: false,
    };
    expect(Object.keys(settleQueryParamOrder(op))).toEqual(Object.keys(op));
    const { queryParamOrder: _order, ...without } = op;
    expect(Object.keys(settleQueryParamOrder({ ...op, bodyOwnedQueryParams: undefined }))).toEqual(
      Object.keys(without),
    );
  });
});

describe('#g30: splitQueryParams', () => {
  const [q, name, z, breed] = ['q', 'name', 'z', 'breed'].map(param);
  const written = (): Operation =>
    operation({
      queryParams: [q, breed, z],
      bodyOwnedQueryParams: [name],
      queryParamOrder: ['q', 'name', 'breed', 'z'],
    });

  it('gives the operation itself when no parameter moves', () => {
    const op = written();
    expect(splitQueryParams(op, (_p, owned) => owned)).toBe(op);
    expect(splitQueryParams(op, (p) => p.name === 'name')).toBe(op);
    const none = operation({ queryParams: [q] });
    expect(splitQueryParams(none, () => false)).toBe(none);
  });

  it('says for each parameter whether the body owns it now', () => {
    const seen: [string, boolean][] = [];
    splitQueryParams(written(), (p, owned) => {
      seen.push([p.name, owned]);
      return owned;
    });
    expect(seen).toEqual([
      ['q', false],
      ['name', true],
      ['breed', false],
      ['z', false],
    ]);
  });

  it('moves a parameter to the body, at its place in the document', () => {
    const op = written();
    const next = splitQueryParams(op, (p, owned) => owned || p.name === 'breed');
    expect(next.queryParams).toEqual([q, z]);
    expect(next.bodyOwnedQueryParams).toEqual([name, breed]);
    expect(next.queryParamOrder).toEqual(['q', 'name', 'breed', 'z']);
    // The parameter is the same object, and the input does not change.
    expect(next.bodyOwnedQueryParams![1]).toBe(breed);
    expect(op.queryParams).toEqual([q, breed, z]);
    expect(op.bodyOwnedQueryParams).toEqual([name]);
  });

  it('moves a parameter back to the query, at its place in the document, and removes the key with the last one', () => {
    const next = splitQueryParams(written(), () => false);
    expect(next.queryParams).toEqual([q, name, breed, z]);
    expect(next.bodyOwnedQueryParams).toBeUndefined();
    expect('queryParamOrder' in next).toBe(false);
  });

  it('removes the key when the body owns each parameter', () => {
    const next = splitQueryParams(written(), () => true);
    expect(next.queryParams).toEqual([]);
    expect(next.bodyOwnedQueryParams).toEqual([q, name, breed, z]);
    expect('queryParamOrder' in next).toBe(false);
  });

  it('writes the key when the body gets its first parameter', () => {
    const op = operation({ queryParams: [q, breed, z] });
    const next = splitQueryParams(op, (p) => p.name === 'breed');
    expect(next.queryParams).toEqual([q, z]);
    expect(next.bodyOwnedQueryParams).toEqual([breed]);
    expect(next.queryParamOrder).toEqual(['q', 'breed', 'z']);
  });

  it('puts a parameter after the others when the operation has no key: the IR of an older version', () => {
    const op = operation({ queryParams: [q, z], bodyOwnedQueryParams: [name, breed] });
    const next = splitQueryParams(op, (p) => p.name === 'breed');
    expect(next.queryParams).toEqual([q, z, name]);
    expect(next.bodyOwnedQueryParams).toEqual([breed]);
    expect(next.queryParamOrder).toEqual(['q', 'z', 'name', 'breed']);
  });

  it('gives each key the place that the parser gives it', () => {
    // The parser writes `bodyOwnedQueryParams` after `queryParams`, also when it has no value,
    // and `queryParamOrder` after the two.
    const op: Operation = {
      name: 'createPet',
      httpMethod: 'post',
      path: '/pets',
      pathParams: [],
      queryParams: [q, breed],
      bodyOwnedQueryParams: undefined,
      headerParams: [],
      cookieParams: [],
      response: { kind: 'primitive', type: 'unknown' },
      errors: [],
      injectIdempotencyKey: false,
    };
    const next = splitQueryParams(op, (p) => p.name === 'breed');
    const keys = Object.keys(next);
    const at = keys.indexOf('queryParams');
    expect(keys.slice(at, at + 4)).toEqual(['queryParams', 'bodyOwnedQueryParams', 'queryParamOrder', 'headerParams']);
    expect(keys.filter((k) => !['bodyOwnedQueryParams', 'queryParamOrder'].includes(k))).toEqual(
      Object.keys(op).filter((k) => k !== 'bodyOwnedQueryParams'),
    );
    // An operation that was written to JSON has no key without a value.
    const reread = JSON.parse(JSON.stringify(op)) as Operation;
    expect('bodyOwnedQueryParams' in reread).toBe(false);
    const again = Object.keys(splitQueryParams(reread, (p) => p.name === 'breed'));
    expect(again.slice(again.indexOf('queryParams'), again.indexOf('queryParams') + 4)).toEqual([
      'queryParams',
      'bodyOwnedQueryParams',
      'queryParamOrder',
      'headerParams',
    ]);
    // The key leaves from its place, and `bodyOwnedQueryParams` stays as the parser writes it.
    const back = splitQueryParams(next, () => false);
    expect(Object.keys(back)).toEqual(Object.keys(op));
    expect(back.bodyOwnedQueryParams).toBeUndefined();
    expect(Object.keys(JSON.parse(JSON.stringify(back)) as object)).toEqual(Object.keys(reread));
  });

  it('keeps each other key of the operation', () => {
    const op = { ...written(), requestBody: ref('Dog'), summary: 'Create a pet.' };
    const next = splitQueryParams(op, () => false);
    expect({ ...next, queryParams: [], bodyOwnedQueryParams: undefined }).toEqual({
      ...op,
      queryParams: [],
      bodyOwnedQueryParams: undefined,
      queryParamOrder: undefined,
    });
  });
});
