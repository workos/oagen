import { describe, it, expect } from 'vitest';
import type { CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import { inputTypes, outputTypes } from '../../src/compat/type-graph.js';
import { mayTakeWhatItNames } from '../../src/compat/type-names.js';

/**
 * #765 (the review of #766): which types callers may read. A field that
 * becomes optional can only be found missing by code that reads it, so the
 * differ has to tell a type something hands back to the caller from one the
 * caller only builds. `outputTypes` is `inputTypes` walked from what the SDK
 * hands out, and `mayTakeWhatItNames` says where a parameter hands a value
 * back.
 */

const symbol = (kind: CompatSymbol['kind'], fqName: string, extra: Partial<CompatSymbol> = {}): CompatSymbol => ({
  id: `${kind}:${fqName}`,
  kind,
  fqName,
  displayName: fqName,
  visibility: 'public',
  stability: 'stable',
  sourceKind: 'generated_resource_constructor',
  ...extra,
});
const type = (name: string, extra: Partial<CompatSymbol> = {}) => symbol('alias', name, extra);
const field = (owner: string, name: string, typeText: string, extra: Partial<CompatSymbol> = {}) =>
  symbol('field', `${owner}.${name}`, { ownerFqName: owner, typeRef: { name: typeText }, ...extra });
const property = (owner: string, name: string, typeText: string) =>
  symbol('property', `${owner}.${name}`, { ownerFqName: owner, typeRef: { name: typeText } });
/** A method that takes `parameters` and returns `returns`. */
const method = (fqName: string, returns: string | undefined, ...parameters: string[]) =>
  symbol('callable', fqName, {
    ownerFqName: fqName.slice(0, fqName.lastIndexOf('.')),
    parameters: parameters.map((name, position) => ({
      publicName: `p${position}`,
      position,
      required: true,
      nullable: false,
      hasDefault: false,
      passing: 'positional' as const,
      type: { name },
      sensitivity: { order: true, publicName: false, requiredness: true, type: true },
    })),
    ...(returns === undefined ? {} : { returns: { name: returns } }),
  });
const snapshot = (...symbols: CompatSymbol[]): CompatSnapshot => ({
  schemaVersion: '1',
  source: { extractedAt: '2026-01-01T00:00:00.000Z' },
  policies: getDefaultPolicy('node'),
  symbols,
});

const pet = [type('Pet'), field('Pet', 'name', 'string'), field('Pet', 'owner', 'Owner')];
const owner = [type('Owner'), field('Owner', 'email', 'string')];
const client = symbol('service_accessor', 'Pets');
const read = (...symbols: CompatSymbol[]) => outputTypes(snapshot(client, ...pet, ...owner, ...symbols));

describe('#765 mayTakeWhatItNames', () => {
  it.each([
    'Pet',
    'Pet[]',
    'readonly Pet[]',
    'Pet | undefined',
    'Pet | Owner',
    'Pet & Owner',
    '{ pet: Pet; owner?: Owner | undefined; }',
    '{ [key: string]: Pet; }',
    '[Pet, Owner]',
    'Promise<Pet>',
    'Array<Pet>',
    'ReadonlyArray<Pet>',
    'Set<Pet>',
    'Iterable<Pet>',
    'list[Pet]',
    'typing.Sequence[Pet]',
    'Partial<Pet>',
    'Pick<Pet, "name">',
    'Omit<Pet, "name" | "owner">',
    'Partial<Omit<Pet, "name">>',
    'Promise<Partial<Pet>[]>',
    'Optional[Pet]',
    'typing.Optional[Pet]',
    'Union[Pet, None]',
    'Option<Pet>',
    'T.nilable(Pet)',
    '"name" | "owner"',
    'string',
    '',
  ])('`%s` only holds what it names', (text) => {
    expect(mayTakeWhatItNames(text)).toBe(false);
  });

  it.each([
    // A function type takes its parameters, wherever it stands in the text.
    '(event: Pet) => void',
    '() => Pet',
    '((event: Pet) => void) | undefined',
    '{ onDone: (event: Pet) => void; }',
    'Array<(event: Pet) => void>',
    'new (pet: Pet) => Owner',
    '(Pet) -> Void',
    // A method and a call signature of an object type written in place.
    '{ onDone(event: Pet): void; }',
    '{ onDone?(event: Pet): void; }',
    '{ (event: Pet): void; }',
    // A generic that is not known to only hold its argument.
    'Handler<Pet>',
    'WritableStream<Pet>',
    'Record<string, Pet>',
    'Map<string, Pet>',
    'Readonly<Pet>',
    'Promise<Handler<Pet>>',
    'Partial<Sink<Pet>>',
    'Callable[[Pet], None]',
    'Dict[str, Pet]',
    // A type that is indexed is written like one that takes arguments.
    'Pet["owner"]',
  ])('`%s` may take what it names', (text) => {
    expect(mayTakeWhatItNames(text)).toBe(true);
  });

  it("reads a name the SDK declares a type under as the SDK's, whatever it is known as elsewhere", () => {
    const declares = (name: string) => name === 'Promise' || name === 'Partial' || name === 'Optional';
    expect(mayTakeWhatItNames('Promise<Pet>', declares)).toBe(true);
    expect(mayTakeWhatItNames('Partial<Pet>', declares)).toBe(true);
    expect(mayTakeWhatItNames('Optional<Pet>', declares)).toBe(true);
    expect(mayTakeWhatItNames('models.Promise<Pet>', declares)).toBe(true);
    expect(mayTakeWhatItNames('Array<Pet>', declares)).toBe(false);
    expect(mayTakeWhatItNames('Pick<Pet, "name">', declares)).toBe(false);
    expect(mayTakeWhatItNames('Promise', declares)).toBe(false);
  });
});

describe('#765 outputTypes: the types callers may read', () => {
  it('starts from what a callable returns', () => {
    const handed = read(method('Pets.get', 'Pet'));
    expect([...handed]).toEqual([
      ['Pet', 'Pets.get'],
      ['Owner', 'Pets.get'],
      // The client class itself: nothing takes or returns it.
      ['Pets', 'Pets'],
    ]);
    expect(handed.member(field('Pet', 'owner', 'Owner'))).toBe('Pets.get');
    expect(handed.requiredMember(field('Owner', 'email', 'string'))).toBe('Pets.get');
  });

  it.each([
    'Pet',
    'Promise<Pet>',
    'Pet[]',
    'Pet | null',
    'Pet | undefined',
    'Record<string, Pet>',
    'Map<string, Pet>',
    'Page<Pet>',
    '[Pet, string]',
    '{ pet: Pet; }',
    'AsyncIterable<Pet>',
    'Readonly<Pet>',
    '() => Pet',
  ])('reads a type returned as `%s`', (returns) => {
    const handed = read(method('Pets.get', returns));
    expect(handed.get('Pet')).toBe('Pets.get');
    expect(handed.requiredMember(field('Pet', 'name', 'string'))).toBe('Pets.get');
  });

  it('starts from the type of a property: of the client, of an error class', () => {
    const handed = read(
      property('Pets', 'last', 'Pet'),
      symbol('service_accessor', 'PetsError'),
      property('PetsError', 'owner', 'Owner | undefined'),
    );
    expect(handed.get('Pet')).toBe('Pets.last');
    // `Owner` is reached through `Pet.owner` first, in snapshot order.
    expect(handed.get('Owner')).toBe('Pets.last');
    expect(read(symbol('service_accessor', 'PetsError'), property('PetsError', 'owner', 'Owner')).get('Owner')).toBe(
      'PetsError.owner',
    );
  });

  it('does not start from a parameter that only holds what it names', () => {
    for (const parameter of ['Pet', 'Pet[]', 'Promise<Pet>', 'Partial<Pet>', 'Omit<Pet, "name">', 'Pet | undefined']) {
      const handed = read(method('Pets.create', 'void', parameter));
      expect([...handed.keys()], parameter).toEqual(['Pets']);
      expect(handed.member(field('Pet', 'name', 'string')), parameter).toBeUndefined();
    }
  });

  it('starts from a parameter that may hand a value back: a callback, a generic that may take its argument', () => {
    for (const parameter of [
      '(event: Pet) => void',
      '((event: Pet) => void) | undefined',
      '{ onDone(event: Pet): void; }',
      'Handler<Pet>',
      'WritableStream<Pet>',
      'Record<string, Pet>',
      // A callback's result is written by the caller, and read whole with its parameters.
      '() => Pet',
    ]) {
      const handed = read(method('Pets.on', 'void', parameter));
      expect(handed.get('Pet'), parameter).toBe('Pets.on');
      expect(handed.get('Owner'), parameter).toBe('Pets.on');
    }
  });

  it('follows a callback through the types a parameter is built from', () => {
    const handed = read(
      type('CreateOptions'),
      field('CreateOptions', 'name', 'string'),
      field('CreateOptions', 'onDone', '(event: DoneEvent) => void'),
      type('DoneEvent'),
      field('DoneEvent', 'pet', 'Pet'),
      method('Pets.create', 'void', 'CreateOptions'),
    );
    // The options are built; what their callback is handed is read.
    expect(handed.has('CreateOptions')).toBe(false);
    expect(handed.get('DoneEvent')).toBe('Pets.create');
    expect(handed.get('Pet')).toBe('Pets.create');
    // A callback the parameter takes in a part that leaves it out is not met.
    // Nothing then takes or hands out what it is handed, which is read as any
    // type the SDK does not use.
    const without = read(
      type('CreateOptions'),
      field('CreateOptions', 'onDone', '(event: DoneEvent) => void'),
      type('DoneEvent'),
      method('Pets.create', 'void', 'Omit<CreateOptions, "onDone">'),
    );
    expect(without.get('DoneEvent')).toBe('DoneEvent');
    expect(without.has('CreateOptions')).toBe(false);
  });

  it('starts from a type nothing takes or hands out, and reads what it is built from', () => {
    // A webhook's payload: the SDK neither takes nor returns it, and the code
    // that parses one reads it, the options it holds included.
    const symbols = [
      client,
      type('CreateOptions'),
      field('CreateOptions', 'owner', 'OwnerInput'),
      type('OwnerInput'),
      field('OwnerInput', 'email', 'string'),
      method('Pets.create', 'void', 'CreateOptions'),
    ];
    const event = [type('PetEvent'), field('PetEvent', 'options', 'CreateOptions')];
    const built = outputTypes(snapshot(...symbols));
    expect([built.has('CreateOptions'), built.has('OwnerInput')]).toEqual([false, false]);
    const held = outputTypes(snapshot(...symbols, ...event));
    expect([...held]).toEqual([
      ['Pets', 'Pets'],
      ['PetEvent', 'PetEvent'],
      ['CreateOptions', 'PetEvent'],
      ['OwnerInput', 'PetEvent'],
    ]);
    expect(held.requiredMember(field('CreateOptions', 'owner', 'OwnerInput'))).toBe('PetEvent');
    // A type something leads to in part is not one nothing leads to: the part is what is read.
    const part = read(method('Pets.get', 'Pick<Pet, "name">'));
    expect(part.get('Pet')).toBe('Pets.get');
    expect(part.member(field('Pet', 'owner', 'Owner'))).toBeUndefined();
  });

  it('does not read what the methods of a class take, whoever takes the class: an override is not told from a call', () => {
    const listener = [
      symbol('service_accessor', 'PetListener'),
      method('PetListener.onPet', 'void', 'Pet'),
      symbol('constructor', 'PetListener.constructor', {
        ownerFqName: 'PetListener',
        parameters: method('x.y', undefined, 'ListenerOptions').parameters,
      }),
      type('ListenerOptions'),
    ];
    // Nothing takes the listener: its method is one callers call, with a `Pet` they build.
    const called = read(...listener);
    expect([called.has('Pet'), called.get('PetListener')]).toEqual([false, 'PetListener']);
    // `subscribe(listener: PetListener)`: a caller's subclass would read the `Pet` its `onPet` is
    // handed, and so would a subclass of a client that a resource class is constructed with. The
    // snapshot records the two alike, so neither counts: what a method takes is built.
    for (const parameter of ['PetListener', '{ listener: PetListener; }', 'PetListener[]', '() => PetListener']) {
      const subscribed = read(...listener, method('Pets.subscribe', 'void', parameter));
      expect([subscribed.has('Pet'), subscribed.has('ListenerOptions')], parameter).toEqual([false, false]);
    }
    const constructedWith = read(
      ...listener,
      symbol('constructor', 'Pets.constructor', {
        ownerFqName: 'Pets',
        parameters: method('x.y', undefined, 'PetListener').parameters,
      }),
      property('PetListener', 'pets', 'Pets'),
    );
    expect(constructedWith.has('Pet')).toBe(false);
    // An interface's method is a member with a function type: the caller writes it, and reads the `Pet`.
    const implemented = read(
      type('PetObserver', { extends: [] }),
      field('PetObserver', 'onPet', '(event: Pet) => void'),
      method('Pets.subscribe', 'void', 'PetObserver'),
      method('Pets.create', 'void', 'Pet'),
    );
    expect(implemented.get('Pet')).toBe('Pets.subscribe');
    expect(implemented.requiredMember(field('Pet', 'name', 'string'))).toBe('Pets.subscribe');
  });

  it('reads the members no field lists: a call signature is a callback, and a returned one hands out its result', () => {
    const handler = type('PetHandler', {
      extends: [],
      hasUnlistedMembers: true,
      unlistedMembers: ['(event: Pet): void'],
    });
    // `on(handler: PetHandler)`, and `create(pet: Pet)` beside it: the handler is handed a `Pet`.
    const taken = read(handler, method('Pets.on', 'void', 'PetHandler'), method('Pets.create', 'void', 'Pet'));
    expect(taken.get('Pet')).toBe('Pets.on');
    expect(read(method('Pets.create', 'void', 'Pet')).has('Pet')).toBe(false);
    // An index signature is no callback: its values are more members the caller supplies, unless
    // they are callbacks themselves.
    const keyed = (value: string) =>
      read(
        type('PetsByName', { extends: [], hasUnlistedMembers: true, unlistedMembers: [`[name: string]: ${value}`] }),
        method('Pets.createAll', 'void', 'PetsByName'),
        method('Pets.create', 'void', 'Pet'),
      );
    expect(keyed('Pet').has('Pet')).toBe(false);
    expect(keyed('(event: Pet) => void').get('Pet')).toBe('Pets.createAll');
    // Returned, its values are handed out as a field's are.
    const index = type('PetsByName', {
      extends: [],
      hasUnlistedMembers: true,
      unlistedMembers: ['[name: string]: Pet'],
    });
    expect(read(index, method('Pets.all', 'PetsByName'), method('Pets.create', 'void', 'Pet')).get('Pet')).toBe(
      'Pets.all',
    );
    // A returned type that is called: what it returns is handed out.
    const factory = type('PetFactory', {
      extends: [],
      hasUnlistedMembers: true,
      unlistedMembers: ['(id: string): Owner'],
    });
    const returned = read(factory, method('Pets.factory', 'PetFactory'), method('Pets.create', 'void', 'Owner'));
    expect(returned.get('Owner')).toBe('Pets.factory');
    // Members the symbol has no text for, or something that is no list of texts, lead nowhere.
    for (const unlistedMembers of [undefined, null, 'Pet', 5, {}, [5, null, ['Pet']]]) {
      const odd = type('PetHandler', {
        extends: [],
        hasUnlistedMembers: true,
        unlistedMembers: unlistedMembers as never,
      });
      const handed = read(odd, method('Pets.on', 'void', 'PetHandler'), method('Pets.create', 'void', 'Pet'));
      expect(handed.has('Pet'), JSON.stringify(unlistedMembers)).toBe(false);
    }
  });

  it('reads a generic the SDK declares itself as one that may take its argument, a `Promise` of its own included', () => {
    const own = type('Promise', { aliasOf: '(value: T) => void' });
    expect(read(own, method('Pets.create', 'void', 'Promise<Pet>')).get('Pet')).toBe('Pets.create');
    expect(read(method('Pets.create', 'void', 'Promise<Pet>')).has('Pet')).toBe(false);
  });

  it('reads the part of a type a callable returns: which members, and whether they are sure to be there', () => {
    const name = field('Pet', 'name', 'string');
    const ownerField = field('Pet', 'owner', 'Owner');
    const members = (returns: string) => {
      const handed = read(method('Pets.get', returns));
      return [
        handed.member(name),
        handed.requiredMember(name),
        handed.member(ownerField),
        handed.requiredMember(ownerField),
      ];
    };
    const get = 'Pets.get';
    expect(members('Pet')).toEqual([get, get, get, get]);
    expect(members('Omit<Pet, "owner">')).toEqual([get, get, undefined, undefined]);
    expect(members('Pick<Pet, "owner">')).toEqual([undefined, undefined, get, get]);
    expect(members('Partial<Pet>')).toEqual([get, undefined, get, undefined]);
    expect(members('Partial<Pick<Pet, "name">>')).toEqual([get, undefined, undefined, undefined]);
    expect(members('Promise<Omit<Pet, "owner">[]>')).toEqual([get, get, undefined, undefined]);
    // A member a part leaves out is not followed to its own type, which
    // nothing then leads to: it is credited to itself, as a type the SDK does
    // not use.
    expect(read(method('Pets.get', 'Omit<Pet, "owner">')).get('Owner')).toBe('Owner');
    expect(read(method('Pets.get', 'Partial<Pet>')).get('Owner')).toBe('Pets.get');
    // One way that keeps a member is enough, in snapshot order.
    const both = read(method('Pets.get', 'Partial<Pet>'), method('Pets.find', 'Pet'));
    expect([both.member(name), both.requiredMember(name)]).toEqual(['Pets.get', 'Pets.find']);
  });

  it('follows supertypes and what an alias stands for, as the walk from the parameters does', () => {
    const handed = outputTypes(
      snapshot(
        client,
        type('Base', { extends: [] }),
        field('Base', 'id', 'string'),
        type('Pet', { extends: ['Base'] }),
        field('Pet', 'name', 'string'),
        type('Result', { aliasOf: 'Pet | Failure' }),
        type('Failure', { extends: [] }),
        method('Pets.get', 'Result'),
      ),
    );
    expect([...handed.keys()].sort()).toEqual(['Base', 'Failure', 'Pet', 'Pets', 'Result']);
    expect(['Base', 'Failure', 'Pet', 'Result'].map((name) => handed.get(name))).toEqual(Array(4).fill('Pets.get'));
    expect(handed.requiredMember(field('Base', 'id', 'string'))).toBe('Pets.get');
  });

  it('ends on types that refer to themselves and to each other', () => {
    const handed = outputTypes(
      snapshot(
        client,
        type('Node'),
        field('Node', 'children', 'Node[]'),
        field('Node', 'parent', 'Tree'),
        type('Tree'),
        field('Tree', 'root', 'Node'),
        method('Pets.tree', 'Promise<Tree>'),
      ),
    );
    expect([...handed.keys()].sort()).toEqual(['Node', 'Pets', 'Tree']);
    // And from a type nothing leads to that refers to itself.
    expect([...outputTypes(snapshot(type('Node'), field('Node', 'children', 'Node[]')))]).toEqual([['Node', 'Node']]);
  });

  it('keeps a type that is both taken and returned in both walks', () => {
    const symbols = [client, ...pet, ...owner, method('Pets.update', 'Pet', 'Pet')];
    expect(inputTypes(snapshot(...symbols)).get('Pet')).toBe('Pets.update');
    expect(outputTypes(snapshot(...symbols)).get('Pet')).toBe('Pets.update');
  });

  it('tells a type callers only build from one they are handed', () => {
    const symbols = [
      client,
      ...pet,
      ...owner,
      type('CreateOptions'),
      field('CreateOptions', 'owner', 'OwnerInput'),
      type('OwnerInput'),
      field('OwnerInput', 'email', 'string'),
      type('Unused'),
      field('Unused', 'note', 'string'),
      method('Pets.create', 'Pet', 'CreateOptions'),
    ];
    const taken = inputTypes(snapshot(...symbols));
    const handed = outputTypes(snapshot(...symbols));
    const use = (name: string) => `${taken.has(name) ? 'taken' : '-'} ${handed.has(name) ? 'handed' : '-'}`;
    expect(
      Object.fromEntries(['CreateOptions', 'OwnerInput', 'Pet', 'Owner', 'Unused'].map((name) => [name, use(name)])),
    ).toEqual({
      CreateOptions: 'taken -',
      OwnerInput: 'taken -',
      Pet: '- handed',
      Owner: '- handed',
      // A type nothing takes or returns is read by code the snapshot does not show.
      Unused: '- handed',
    });
    expect(handed.get('Unused')).toBe('Unused');
  });

  it('answers nothing for a symbol that is no member of a type it reached', () => {
    const handed = read(method('Pets.get', 'Pet'));
    expect(handed.member(field('Other', 'name', 'string'))).toBeUndefined();
    expect(handed.member(symbol('field', 'Pet.name'))).toBeUndefined();
    expect(handed.requiredMember(field('Pet', 'missing', 'string'))).toBe('Pets.get');
  });

  it('reads no text that is not one, and a snapshot with nothing to start from', () => {
    const odd = [undefined, null, 5, '', [], {}, { name: 5 }, { name: null }, { name: ['Pet'] }];
    for (const value of odd) {
      const symbols = [
        client,
        ...pet,
        ...owner,
        symbol('callable', 'Pets.get', { ownerFqName: 'Pets', returns: value as never, parameters: value as never }),
        symbol('property', 'Pets.last', { ownerFqName: 'Pets', typeRef: value as never }),
        symbol('callable', 'Pets.on', {
          ownerFqName: 'Pets',
          parameters: [value, { type: value }, { type: { name: value } }] as never,
        }),
      ];
      // Nothing leads anywhere, so each type is one the SDK does not use.
      expect([...outputTypes(snapshot(...symbols))], JSON.stringify(value)).toEqual([
        ['Pets', 'Pets'],
        ['Pet', 'Pet'],
        ['Owner', 'Pet'],
      ]);
    }
    expect([...outputTypes(snapshot())]).toEqual([]);
    expect([...outputTypes(snapshot(...pet, ...owner))]).toEqual([
      ['Pet', 'Pet'],
      ['Owner', 'Pet'],
    ]);
  });
});
