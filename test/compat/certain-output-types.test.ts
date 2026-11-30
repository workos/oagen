import { describe, it, expect } from 'vitest';
import type { CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import { certainOutputTypes, inputTypes, outputTypes } from '../../src/compat/type-graph.js';
import { typesPlacedIn, typesTakenIn, withTypeArguments, WHOLE_TYPE } from '../../src/compat/type-names.js';
import type { TypePart } from '../../src/compat/type-names.js';

/**
 * #772: which types the snapshot shows callers being handed. A field that
 * becomes optional is reported where a reader finds it missing, so the differ
 * needs the reader to be there: `outputTypes` takes a type for read unless it
 * is shown to be built only, `certainOutputTypes` holds the ones a callable
 * or a property is seen to hand out. `typesPlacedIn` is how it reads a type
 * text: for the names the text places, and not for every name in it.
 */

// ---------------------------------------------------------------------------
// typesPlacedIn
// ---------------------------------------------------------------------------

const DECLARED = new Set(['Pet', 'Owner', 'Page', 'Sink', 'Handler']);
const declares = (name: string) => DECLARED.has(name);

const partText = (part: TypePart): string =>
  part === WHOLE_TYPE
    ? ''
    : `{${part.only ? 'only' : 'less'} ${[...part.keys].join(',')}${part.optional ? ' optional' : ''}}`;

/** What a text places of the names this file declares and of `T`: `+` held, `-` taken. */
const placed = (text: string, part?: TypePart): string =>
  typesPlacedIn(text, { declares, part })
    .filter(({ name }) => declares(name) || name === 'T')
    .map(
      (found) =>
        `${found.taken ? '-' : '+'}${found.name}` +
        `${found.arguments ? `<${found.arguments.join(', ')}>` : ''}${partText(found.part)}`,
    )
    .join(' ');

describe('#772 typesPlacedIn', () => {
  it.each([
    ['Pet', '+Pet'],
    ['models.Pet', '+Pet'],
    ['(Pet)', '+Pet'],
    ['Pet | null', '+Pet'],
    ['Pet | Owner', '+Pet +Owner'],
    ['Pet[]', '+Pet'],
    ['readonly Pet[]', '+Pet'],
    ['(Pet | null)[]', '+Pet'],
    ['Pet[][]', '+Pet'],
    ['[Pet, Owner]', '+Pet +Owner'],
    ['[first: Pet, second?: Owner]', '+Pet +Owner'],
    ['[Pet, ...Owner[]]', '+Pet +Owner'],
    ['[Pet?]', '+Pet'],
    ['{ pet: Pet; owner?: Owner | undefined; }', '+Pet +Owner'],
    ['{ readonly pet: Pet; }', '+Pet'],
    ['{ "pet-id": Pet; }', '+Pet'],
    ['{ [key: string]: Pet; }', '+Pet'],
    ['{ readonly [key: string]: Pet; }', '+Pet'],
    ['Promise<Pet>', '+Pet'],
    ['Promise<Pet[] | null>', '+Pet'],
    ['Array<Pet>', '+Pet'],
    ['ReadonlyArray<Pet>', '+Pet'],
    ['Set<Pet>', '+Pet'],
    ['AsyncIterable<Pet>', '+Pet'],
    ['Record<string, Pet>', '+Pet'],
    ['Map<Owner, Pet>', '+Owner +Pet'],
    ['ReadonlyMap<string, Pet>', '+Pet'],
  ])('`%s` holds what it names', (text, expected) => {
    expect(placed(text)).toBe(expected);
  });

  it.each([
    ['() => Pet', '+Pet'],
    ['(event: Pet) => void', '-Pet'],
    ['(event: Pet) => Owner', '-Pet +Owner'],
    ['(event?: Pet, ...rest: Owner[]) => void', '-Pet -Owner'],
    ['({ id }: Pet) => void', '-Pet'],
    ['new (pet: Pet) => Owner', '-Pet +Owner'],
    ['((event: Pet) => void) | undefined', '-Pet'],
    ['Array<(event: Pet) => Owner>', '-Pet +Owner'],
    ['Promise<(event: Pet) => Owner>', '-Pet +Owner'],
    ['{ onDone: (event: Pet) => Owner; }', '-Pet +Owner'],
    ['{ onDone(event: Pet): Owner; }', '-Pet +Owner'],
    ['{ onDone?(event: Pet): Owner; }', '-Pet +Owner'],
    ['{ (event: Pet): Owner; }', '-Pet +Owner'],
    ['{ new (event: Pet): Owner; }', '-Pet +Owner'],
    // A function's `|` belongs to what it returns.
    ['(event: Pet) => Owner | null', '-Pet +Owner'],
    // A parameter of a function that is itself a parameter is held again.
    ['(listener: (pet: Pet) => void) => Owner', '+Pet +Owner'],
    ['(build: () => Pet) => void', '-Pet'],
    ['(setup: (emit: (pet: Pet) => void) => void) => void', '-Pet'],
    // A type predicate says nothing of what the function hands out.
    ['(value: Owner) => value is Pet', '-Owner'],
  ])('`%s` takes its parameters and holds its result', (text, expected) => {
    expect(placed(text)).toBe(expected);
  });

  it.each([
    ['Partial<Pet>', '+Pet{less  optional}'],
    ['Pick<Pet, "name">', '+Pet{only name}'],
    ['Omit<Pet, "name" | "id">', '+Pet{less name,id}'],
    ['Partial<Omit<Pet, "name">>', '+Pet{less name optional}'],
    ['Promise<Partial<Pet>[]>', '+Pet{less  optional}'],
    ['Pick<Pet | Owner, "name">', '+Pet{only name} +Owner{only name}'],
    // `Readonly` takes every member, each as its type declares it.
    ['Readonly<Pet>', '+Pet{less }'],
    ['Readonly<Pick<Pet, "name">>', '+Pet{only name}'],
    ['Omit<Readonly<Pet>, "name">', '+Pet{less name}'],
    ['(patch: Partial<Pet>) => void', '-Pet{less  optional}'],
  ])('`%s` takes a part of what it names', (text, expected) => {
    expect(placed(text)).toBe(expected);
  });

  it('hands on the arguments of a type the SDK declares, unread, with the part it stands in', () => {
    expect(placed('Page<Pet>')).toBe('+Page<Pet>');
    expect(placed('Sink<Pet>')).toBe('+Sink<Pet>');
    expect(placed('Page<Pet | null, string>')).toBe('+Page<Pet | null, string>');
    expect(placed('Promise<Page<Pet>>')).toBe('+Page<Pet>');
    expect(placed('(handler: Handler<Pet>) => void')).toBe('-Handler<Pet>');
    expect(placed('Omit<Page<Pet>, "cursor">')).toBe('+Page<Pet>{less cursor}');
    expect(placed('Partial<Page<Pet>>')).toBe('+Page<Pet>{less  optional}');
    // An argument in the parentheses a type parameter is written out in is the same argument.
    expect(placed('Page<(Pet | null)>')).toBe('+Page<Pet | null>');
    expect(placed('Page<((Pet))>')).toBe('+Page<Pet>');
    // A name the SDK declares is the SDK's, whatever it means elsewhere.
    const own = (name: string) => name === 'Promise' || name === 'Partial' || name === 'Readonly' || name === 'Pet';
    const found = (text: string) =>
      typesPlacedIn(text, { declares: own }).map(({ name, arguments: args }) => `${name}<${args?.join(', ') ?? ''}>`);
    expect(found('Promise<Pet>')).toEqual(['Promise<Pet>']);
    expect(found('Partial<Pet>')).toEqual(['Partial<Pet>']);
    expect(found('Readonly<Pet>')).toEqual(['Readonly<Pet>']);
  });

  it('says which names stand beside each other in a union', () => {
    const beside = (text: string) =>
      typesPlacedIn(text, { declares }).map(
        (found) =>
          `${found.name}${partText(found.part)}: ${(found.beside ?? []).map((other) => `${other.name}${partText(other.part)}`).join(', ')}`,
      );
    expect(beside('Pet')).toEqual(['Pet: ']);
    expect(beside('Pet | Owner')).toEqual(['Pet: Owner', 'Owner: Pet']);
    expect(beside('Pet | Partial<Pet>')).toEqual(['Pet: Pet{less  optional}', 'Pet{less  optional}: Pet']);
    // One union, however it is grouped, and whatever part or generic a member stands under.
    expect(beside('(Pet | Owner) | Page<Pet>')).toEqual(['Pet: Owner, Page', 'Owner: Pet, Page', 'Page: Pet, Owner']);
    expect(beside('Readonly<Pet | Owner>')).toEqual(['Pet{less }: Owner{less }', 'Owner{less }: Pet{less }']);
    // What a member of the union holds is not beside the other members.
    expect(beside('Pet[] | Promise<Owner>')).toEqual(['Pet: ', 'Owner: ']);
    expect(beside('{ pet: Pet | Owner; } | Page')).toEqual(['Pet: Owner', 'Owner: Pet', 'Page: ']);
    // A path is one member, with its segments.
    expect(beside('models.Pet | Owner')).toEqual([
      'models.Pet: Owner',
      'models: Owner',
      'Pet: Owner',
      'Owner: models.Pet, models, Pet',
    ]);
  });

  it('places the declared types of an intersection, each amid the others and what the object types require', () => {
    const amid = (text: string) =>
      typesPlacedIn(text, { declares })
        .filter(({ name }) => declares(name))
        .map(
          (found) =>
            `${found.name}${partText(found.part)}: ${(found.amid?.types ?? []).map((other) => `${other.name}${partText(other.part)}`).join(', ')}` +
            ` [${found.amid?.required.join(', ') ?? ''}]`,
        );
    expect(amid('Pet')).toEqual(['Pet:  []']);
    expect(amid('Pet & Owner')).toEqual(['Pet: Owner []', 'Owner: Pet []']);
    expect(amid('Pet & { name: string; tag?: string; }')).toEqual(['Pet:  [name]']);
    expect(amid('Promise<(Pet & Owner)[]>')).toEqual(['Pet: Owner []', 'Owner: Pet []']);
    expect(amid('Partial<Pet> & Readonly<Owner> & { id: string; }')).toEqual([
      'Pet{less  optional}: Owner{less } [id]',
      'Owner{less }: Pet{less  optional} [id]',
    ]);
    expect(amid('Page<Pet> & Owner')).toEqual(['Page: Owner []', 'Owner: Page []']);
    // In a union, each stands beside the union's other members as well.
    expect(
      typesPlacedIn('(Pet & Owner) | Page', { declares }).map(
        (found) => `${found.name}: ${found.beside?.map(({ name }) => name).join(', ')}`,
      ),
    ).toEqual(['Pet: Owner, Page', 'Owner: Pet, Page', 'Page: Pet, Owner']);
    // What an object type of the intersection holds is not read.
    expect(placed('Pet & { owner: Owner; }')).toBe('+Pet');
    // A member that does not say which members it has, and the intersection places nothing.
    for (const text of [
      'Pet & Promise<Owner>',
      'Pet & Owner[]',
      'Pet & (() => Owner)',
      'Pet & (Owner | Page)',
      'Pet & { [key: string]: Owner; }',
      'Pet & { save(): Owner; }',
      'Pet & Pick<Owner, Keys>',
      'Pet & WritableStream<Owner>',
    ]) {
      expect(typesPlacedIn(text, { declares }), text).toEqual([]);
    }
    // Taken in part, it is not read.
    expect(placed('Omit<Pet & Owner, "name">')).toBe('');
    expect(placed('Partial<Pet & Owner>')).toBe('');
  });

  it.each([
    // A generic that is not known to hold its argument.
    'WritableStream<Pet>',
    'AsyncGenerator<Pet, void, undefined>',
    'Required<Pet>',
    'NonNullable<Pet>',
    // A wrapper whose keys the text does not spell.
    'Omit<Pet, Keys>',
    'Pick<Pet, keyof Owner>',
    'Partial<Pet, Owner>',
    // What stands under a part and names no declared type.
    'Omit<{ a: Pet; }, "a">',
    'Pick<Pet[], "length">',
    'Readonly<() => Pet>',
    'Readonly<Pet[]>',
    'Partial<(pet: Pet) => void>',
    // What the text does not say.
    'Pet extends Owner ? Pet : Owner',
    'value is Pet',
    'asserts value is Pet',
    'Pet["owner"]',
    'keyof Pet',
    'typeof Pet',
    '{ [K in keyof Pet]: Owner; }',
    '<U>(pet: Pet) => U',
    '{ map<U>(pet: Pet): U; }',
    '"Pet" | "Owner"',
    '`pet_${Pet}`',
    // Another language's function type and generics.
    '(Pet) -> Owner',
    'list[Pet]',
    'Optional[Pet]',
    // A text whose brackets do not pair up.
    'Promise<Pet',
    '((Pet',
    'Pet>',
    '{ pet: Pet',
    '',
  ])('`%s` places nothing', (text) => {
    expect(typesPlacedIn(text, { declares })).toEqual([]);
  });

  it('reads a text taken in part for the names at its top, and nothing else of it', () => {
    const name: TypePart = { keys: new Set(['name']), only: true, optional: false };
    expect(placed('Pet', name)).toBe('+Pet{only name}');
    expect(placed('Pet | Owner', name)).toBe('+Pet{only name} +Owner{only name}');
    expect(placed('Omit<Pet, "id">', name)).toBe('+Pet{only name}');
    expect(placed('Page<Pet>', name)).toBe('+Page<Pet>{only name}');
    for (const text of ['Pet[]', '{ name: Pet; }', '(pet: Pet) => Owner', 'Promise<Pet>', 'Record<string, Pet>']) {
      expect(placed(text, name), text).toBe('');
    }
  });

  it('does not read the text a type stands for when the type records its members', () => {
    expect(typesPlacedIn('Pet & { name: string; }', { declares, membersRecorded: true })).toEqual([]);
    expect(typesPlacedIn('{ owner: Owner; }', { declares, membersRecorded: true })).toEqual([]);
    expect(typesPlacedIn('Pet', { declares, membersRecorded: true })).toEqual([]);
  });

  it('places only names the text mentions, each where every name of the text is read', () => {
    const texts = [
      'Pet',
      'Promise<Pet[] | null>',
      '(event: Pet) => Owner',
      '{ onDone(event: Pet): Owner; pets: Record<string, Pet>; }',
      'Partial<Omit<Pet, "name">> | Page<Owner>',
      'Readonly<Pet> | Map<string, Owner>',
    ];
    for (const text of texts) {
      const every = new Set(typesTakenIn(text, { declares }).map(({ name }) => name));
      for (const { name } of typesPlacedIn(text, { declares })) expect(every.has(name), `${text}: ${name}`).toBe(true);
    }
  });

  it('never throws on a value that is no type text', () => {
    for (const text of [
      '|',
      '&',
      '=>',
      '() =>',
      '(a:) => ',
      '{ : }',
      '{ a: }',
      '[,]',
      '<>',
      'Pet<>',
      'Pet<,>',
      '?',
      '...',
    ]) {
      expect(() => typesPlacedIn(text, { declares }), text).not.toThrow();
    }
  });
});

describe('#772 withTypeArguments', () => {
  const bound = new Map([
    ['T', 'Pet | null'],
    ['U', 'Owner'],
  ]);

  it.each([
    ['T', 'Pet | null'],
    [' T ', 'Pet | null'],
    ['U', 'Owner'],
    ['T[]', '(Pet | null)[]'],
    ['Promise<U>', 'Promise<Owner>'],
    ['Page<T>', 'Page<(Pet | null)>'],
    ['Record<string, T>', 'Record<string, (Pet | null)>'],
    ['(value: T) => U', '(value: (Pet | null)) => Owner'],
    ['T | Partial<T>', '(Pet | null) | Partial<(Pet | null)>'],
    // Only whole names, and none in a string literal; a template's placeholder is a type.
    ['TT | T.x | ns.T | $T', 'TT | T.x | ns.T | $T'],
    ['"T" | \'U\' | `T`', '"T" | \'U\' | `T`'],
    ['`pet_${U}`', '`pet_${Owner}`'],
    ['string', 'string'],
    ['', ''],
  ])('writes `%s` as `%s`', (text, expected) => {
    expect(withTypeArguments(text, bound)).toBe(expected);
  });

  it("replaces a property or a parameter that bears a type parameter's name as well, and its type still reads", () => {
    expect(withTypeArguments('{ T: T; }', bound)).toBe('{ (Pet | null): (Pet | null); }');
    expect(placed(withTypeArguments('{ T: T; }', bound))).toBe('+Pet');
    expect(placed(withTypeArguments('{ U: U; }', bound))).toBe('+Owner');
    expect(placed(withTypeArguments('(T: T) => U', bound))).toBe('-Pet +Owner');
    // A method of that name is no member this reads.
    expect(placed(withTypeArguments('{ T(pet: U): U; }', bound))).toBe('');
  });

  it('leaves a text as it is when nothing is bound', () => {
    expect(withTypeArguments('Page<T>', new Map())).toBe('Page<T>');
  });
});

// ---------------------------------------------------------------------------
// certainOutputTypes
// ---------------------------------------------------------------------------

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
const type = (name: string, extra: Partial<CompatSymbol> = {}) => symbol('alias', name, { extends: [], ...extra });
const field = (owner: string, name: string, typeText: string, extra: Partial<CompatSymbol> = {}) =>
  symbol('field', `${owner}.${name}`, { ownerFqName: owner, typeRef: { name: typeText }, optional: false, ...extra });
const property = (owner: string, name: string, typeText: string) =>
  symbol('property', `${owner}.${name}`, { ownerFqName: owner, typeRef: { name: typeText } });
const parameters = (...texts: string[]) =>
  texts.map((name, position) => ({
    publicName: `p${position}`,
    position,
    required: true,
    nullable: false,
    hasDefault: false,
    passing: 'positional' as const,
    type: { name },
    sensitivity: { order: true, publicName: false, requiredness: true, type: true },
  }));
/** A method that takes `texts` and returns `returns`. */
const method = (fqName: string, returns: string | undefined, ...texts: string[]) =>
  symbol('callable', fqName, {
    ownerFqName: fqName.slice(0, fqName.lastIndexOf('.')),
    parameters: parameters(...texts),
    ...(returns === undefined ? {} : { returns: { name: returns } }),
  });
const snapshot = (...symbols: CompatSymbol[]): CompatSnapshot => ({
  schemaVersion: '1',
  source: { extractedAt: '2026-01-01T00:00:00.000Z' },
  policies: getDefaultPolicy('node'),
  symbols,
});

const NAME = field('Pet', 'name', 'string');
const pet = [type('Pet'), NAME, field('Pet', 'owner', 'Owner')];
const owner = [type('Owner'), field('Owner', 'email', 'string')];
const client = symbol('service_accessor', 'Pets');
const seen = (...symbols: CompatSymbol[]) => certainOutputTypes(snapshot(client, ...pet, ...owner, ...symbols));

describe('#772 certainOutputTypes: the types the snapshot shows callers being handed', () => {
  it('starts from what a callable returns and from the type of a property', () => {
    const handed = seen(method('Pets.get', 'Promise<Pet>'));
    expect([...handed]).toEqual([
      ['Pet', 'Pets.get'],
      ['Owner', 'Pets.get'],
    ]);
    expect(handed.requiredMember(NAME)).toBe('Pets.get');
    expect(handed.requiredMember(field('Owner', 'email', 'string'))).toBe('Pets.get');
    expect(seen(property('Pets', 'last', 'Pet | undefined')).requiredMember(NAME)).toBe('Pets.last');
    expect(
      seen(symbol('service_accessor', 'PetsError'), property('PetsError', 'pet', 'Pet')).requiredMember(NAME),
    ).toBe('PetsError.pet');
  });

  it('reads no type the SDK neither takes nor hands out, where outputTypes reads every one', () => {
    const symbols = [client, ...pet, ...owner, type('Unused'), field('Unused', 'note', 'string')];
    expect([...certainOutputTypes(snapshot(...symbols))]).toEqual([]);
    expect([...outputTypes(snapshot(...symbols)).keys()]).toEqual(['Pets', 'Pet', 'Owner', 'Unused']);
    expect([...certainOutputTypes(snapshot())]).toEqual([]);
  });

  it('reads nothing a parameter only holds', () => {
    for (const parameter of ['Pet', 'Pet[]', 'Promise<Pet>', 'Partial<Pet>', 'Record<string, Pet>', 'Readonly<Pet>']) {
      const handed = seen(method('Pets.create', 'void', parameter));
      expect([...handed.keys()], parameter).toEqual([]);
      expect(handed.member(NAME), parameter).toBeUndefined();
      // And the walk from the parameters still finds the type built.
      expect(inputTypes(snapshot(client, ...pet, ...owner, method('Pets.create', 'void', parameter))).has('Pet')).toBe(
        true,
      );
    }
  });

  it('reads what a callback the SDK takes is handed, and not what it returns', () => {
    for (const parameter of [
      '(event: Pet) => void',
      '((event: Pet) => void) | undefined',
      '{ onDone(event: Pet): void; }',
      '(events: Pet[]) => Promise<void>',
    ]) {
      expect(seen(method('Pets.on', 'void', parameter)).requiredMember(NAME), parameter).toBe('Pets.on');
    }
    // What the callback is handed to call, the caller builds the arguments of.
    for (const parameter of ['() => Pet', '() => Promise<Pet>', '(emit: (pet: Pet) => void) => void']) {
      expect(seen(method('Pets.each', 'void', parameter)).has('Pet'), parameter).toBe(false);
    }
    // And what such a function hands a listener the caller writes is read again.
    expect(
      seen(method('Pets.each', 'void', '(subscribe: (listener: (pet: Pet) => void) => void) => void')).has('Pet'),
    ).toBe(true);
    expect(
      seen(method('Pets.each', 'void', '(setup: (wire: (send: (pet: Pet) => void) => void) => void) => void')).has(
        'Pet',
      ),
    ).toBe(false);
    // A constructor's parameters are read as a callable's are.
    const built = symbol('constructor', 'Pets.constructor', {
      ownerFqName: 'Pets',
      parameters: parameters('{ onPet: (pet: Pet) => void; }'),
    });
    expect(seen(built).requiredMember(NAME)).toBe('Pets.constructor');
  });

  it('reads what a function the SDK hands out returns, and not what it takes', () => {
    expect(seen(method('Pets.getter', '() => Pet')).requiredMember(NAME)).toBe('Pets.getter');
    expect(seen(method('Pets.setter', '(pet: Pet) => void')).has('Pet')).toBe(false);
    expect(seen(method('Pets.subscribe', '(listener: (pet: Pet) => void) => void')).has('Pet')).toBe(true);
  });

  it('follows a callback through the types a parameter is built from, on the side each stands', () => {
    const handed = seen(
      type('CreateOptions'),
      field('CreateOptions', 'name', 'string'),
      field('CreateOptions', 'onDone', '(event: DoneEvent) => Reply'),
      type('DoneEvent'),
      field('DoneEvent', 'pet', 'Pet'),
      field('DoneEvent', 'ack', '(receipt: Receipt) => void'),
      type('Receipt'),
      field('Receipt', 'at', 'string'),
      type('Reply'),
      field('Reply', 'ok', 'boolean'),
      method('Pets.create', 'void', 'CreateOptions'),
    );
    // The options, what their callback returns and what it passes on are built;
    // what the callback is handed is read.
    expect([...handed]).toEqual([
      ['DoneEvent', 'Pets.create'],
      ['Pet', 'Pets.create'],
      ['Owner', 'Pets.create'],
    ]);
    // A callback the parameter takes in a part that leaves it out is not met.
    const without = seen(
      type('CreateOptions'),
      field('CreateOptions', 'onDone', '(event: Pet) => void'),
      method('Pets.create', 'void', 'Omit<CreateOptions, "onDone">'),
    );
    expect([...without]).toEqual([]);
  });

  it('keeps a type that is built and handed in the answer, and one that is only built out of it', () => {
    const both = seen(method('Pets.update', 'Pet', 'Pet'));
    expect(both.requiredMember(NAME)).toBe('Pets.update');
    // In snapshot order: taken by one method, returned by a later one.
    const later = seen(method('Pets.create', 'void', 'Pet'), method('Pets.get', 'Pet'));
    expect([...later]).toEqual([
      ['Pet', 'Pets.get'],
      ['Owner', 'Pets.get'],
    ]);
  });

  it('reads the part of a type that is handed out: which members, and whether they are sure to be there', () => {
    const ownerField = field('Pet', 'owner', 'Owner');
    const members = (returns: string) => {
      const handed = seen(method('Pets.get', returns));
      return [
        handed.member(NAME),
        handed.requiredMember(NAME),
        handed.member(ownerField),
        handed.requiredMember(ownerField),
      ];
    };
    const get = 'Pets.get';
    expect(members('Pet')).toEqual([get, get, get, get]);
    expect(members('Readonly<Pet>')).toEqual([get, get, get, get]);
    expect(members('Omit<Pet, "owner">')).toEqual([get, get, undefined, undefined]);
    expect(members('Pick<Pet, "owner">')).toEqual([undefined, undefined, get, get]);
    expect(members('Partial<Pet>')).toEqual([get, undefined, get, undefined]);
    expect(members('Promise<Partial<Pick<Pet, "name">>[]>')).toEqual([get, undefined, undefined, undefined]);
    // `Required<Pet>` hands out members that are there whatever `Pet` says: not read.
    expect(members('Required<Pet>')).toEqual([undefined, undefined, undefined, undefined]);
    // A member a part leaves out is not followed to its own type; one it keeps is.
    expect(seen(method('Pets.get', 'Omit<Pet, "owner">')).has('Owner')).toBe(false);
    expect(seen(method('Pets.get', 'Partial<Pet>')).get('Owner')).toBe('Pets.get');
    // One way that keeps a member is enough, in snapshot order.
    const two = seen(method('Pets.find', 'Partial<Pet>'), method('Pets.get', 'Pet'));
    expect([two.member(NAME), two.requiredMember(NAME)]).toEqual(['Pets.find', 'Pets.get']);
  });

  it('does not count on a member beside a type that may leave one of that name out', () => {
    const draft = [type('Draft'), field('Draft', 'name', 'string', { optional: true })];
    const named = [type('Named'), field('Named', 'name', 'string')];
    const through = (returns: string) => {
      const handed = seen(...draft, ...named, method('Pets.get', returns));
      return [handed.member(NAME), handed.requiredMember(NAME)];
    };
    const get = 'Pets.get';
    expect(through('Pet | null')).toEqual([get, get]);
    expect(through('Pet | Named')).toEqual([get, get]);
    expect(through('Pet | Owner')).toEqual([get, get]);
    expect(through('Pet | Partial<Pet>')).toEqual([get, undefined]);
    expect(through('Partial<Pet> | Pet')).toEqual([get, undefined]);
    expect(through('Pet | Draft')).toEqual([get, undefined]);
    expect(through('Pet | Partial<Named>')).toEqual([get, undefined]);
    expect(through('Promise<(Pet | Draft)[]>')).toEqual([get, undefined]);
    // A part that leaves the member out says nothing of it.
    expect(through('Pet | Omit<Draft, "name">')).toEqual([get, get]);
    expect(through('Pet | Pick<Pet, "owner">')).toEqual([get, get]);
    // Beside it in another text is not beside it.
    expect(through('{ pet: Pet; draft: Draft; }')).toEqual([get, get]);
    // And another way that hands the type alone still counts.
    const two = seen(...draft, method('Pets.find', 'Pet | Draft'), method('Pets.get', 'Pet'));
    expect([two.member(NAME), two.requiredMember(NAME)]).toEqual(['Pets.find', 'Pets.get']);
    // Through an alias of the union as well.
    const alias = seen(
      ...draft,
      type('Either', { extends: undefined, aliasOf: 'Pet | Draft' }),
      method('Pets.get', 'Either'),
    );
    expect([alias.member(NAME), alias.requiredMember(NAME)]).toEqual([get, undefined]);
  });

  it('counts on a member beside a type that may leave one out where a reader can tell the two apart', () => {
    const whole = { hasUnlistedMembers: false };
    const cat = [type('Cat', whole), field('Cat', 'kind', '"cat"'), field('Cat', 'name', 'string')];
    const name = field('Cat', 'name', 'string');
    const through = (other: CompatSymbol[], returns = 'Cat | Other') =>
      certainOutputTypes(snapshot(client, ...cat, ...other, method('Pets.get', returns))).requiredMember(name);
    const optionalName = field('Other', 'name', 'string', { optional: true });
    // No member to tell them apart by: every member of the one is a member of the other.
    expect(through([type('Other', whole), field('Other', 'kind', 'string'), optionalName])).toBeUndefined();
    expect(through([type('Other', whole), field('Other', 'kind', '"cat" | "dog"'), optionalName])).toBeUndefined();
    expect(
      through([type('Other', whole), field('Other', 'kind', '"dog"', { optional: true }), optionalName]),
    ).toBeUndefined();
    // A member with no literal in common, in either quotes; a number; a boolean.
    expect(through([type('Other', whole), field('Other', 'kind', '"dog"'), optionalName])).toBe('Pets.get');
    expect(through([type('Other', whole), field('Other', 'kind', "'dog' | 'bird'"), optionalName])).toBe('Pets.get');
    expect(through([type('Other', whole), field('Other', 'kind', "'cat'"), optionalName])).toBeUndefined();
    expect(through([type('Other', whole), field('Other', 'kind', '1'), optionalName])).toBe('Pets.get');
    expect(through([type('Other', whole), field('Other', 'kind', 'false'), optionalName])).toBe('Pets.get');
    // A member the other does not have at all: `'kind' in value`.
    expect(through([type('Other', whole), optionalName])).toBe('Pets.get');
    expect(
      through([type('Other', whole), field('Other', 'kind', 'string'), optionalName], 'Cat | Omit<Other, "kind">'),
    ).toBe('Pets.get');
    // Not where the snapshot does not say the fields are all the other has, or it inherits from a type it does not record.
    expect(through([type('Other'), optionalName])).toBeUndefined();
    expect(through([type('Other', { ...whole, extends: ['Elsewhere'] }), optionalName])).toBeUndefined();
    expect(through([type('Other', { ...whole, hasUnlistedMembers: true }), optionalName])).toBeUndefined();
    // An inherited member counts as the other's.
    expect(
      through([
        type('Base', whole),
        field('Base', 'kind', 'string'),
        type('Other', { ...whole, extends: ['Base'] }),
        optionalName,
      ]),
    ).toBeUndefined();
    // One type in two parts is never told from itself.
    expect(through([], 'Cat | Partial<Cat>')).toBeUndefined();
    expect(through([], 'Cat | Partial<Pick<Cat, "name">>')).toBeUndefined();
  });

  it('reads a member of an intersection as declared where no other member of it requires one of that name', () => {
    const whole = { hasUnlistedMembers: false };
    const named = [type('Named', whole), field('Named', 'name', 'string')];
    const nicknamed = [type('Nicknamed', whole), field('Nicknamed', 'name', 'string', { optional: true })];
    const tagged = [type('Tagged', whole), field('Tagged', 'tag', 'string')];
    const through = (returns: string, ...more: CompatSymbol[]) => {
      const handed = seen(...named, ...nicknamed, ...tagged, ...more, method('Pets.get', returns));
      return [handed.member(NAME), handed.requiredMember(NAME)];
    };
    const get = 'Pets.get';
    expect(through('Pet & Tagged')).toEqual([get, get]);
    expect(through('Promise<Pet & Tagged>')).toEqual([get, get]);
    expect(through('Pet & { requestId: string; }')).toEqual([get, get]);
    // Another member that requires a `name`: it is there whatever `Pet` says.
    expect(through('Pet & Named')).toEqual([get, undefined]);
    expect(through('Pet & { name: string; }')).toEqual([get, undefined]);
    expect(through('Pet & Tagged & Named')).toEqual([get, undefined]);
    // One that lets it be left out does not hold it there.
    expect(through('Pet & Nicknamed')).toEqual([get, get]);
    expect(through('Pet & { name?: string; }')).toEqual([get, get]);
    expect(through('Pet & Partial<Named>')).toEqual([get, get]);
    expect(through('Pet & Omit<Named, "name">')).toEqual([get, get]);
    // One whose members the snapshot does not record whole says nothing, and the member is not counted on.
    expect(through('Pet & Unlisted', type('Unlisted'))).toEqual([get, undefined]);
    expect(through('Pet & PetClass', symbol('service_accessor', 'PetClass'))).toEqual([get, undefined]);
    expect(through('Pet & Elsewhere')).toEqual([get, undefined]);
    // The other members are reached as well, each amid the rest: `Pet`, as
    // this file declares it, does not say its fields are all it has.
    const tag = field('Tagged', 'tag', 'string');
    expect(seen(...tagged, method('Pets.get', 'Pet & Tagged')).requiredMember(tag)).toBeUndefined();
    const both = certainOutputTypes(
      snapshot(client, type('Pet', whole), NAME, ...tagged, method('Pets.get', 'Pet & Tagged')),
    );
    expect([both.requiredMember(tag), both.requiredMember(NAME)]).toEqual([get, get]);
    // And another way that hands the type alone still counts.
    const two = seen(...named, method('Pets.find', 'Pet & Named'), method('Pets.get', 'Pet'));
    expect([two.member(NAME), two.requiredMember(NAME)]).toEqual(['Pets.find', get]);
  });

  it("reads a member a subtype lists as the subtype's, and the rest off the types it extends", () => {
    const base = [type('Base'), field('Base', 'id', 'string'), field('Base', 'name', 'string')];
    const id = field('Base', 'id', 'string');
    const baseName = field('Base', 'name', 'string');
    // A subtype that lists what it inherits (TypeScript's extractor does): its record is the one read.
    const listed = certainOutputTypes(
      snapshot(
        client,
        ...base,
        type('Named', { extends: ['Base'] }),
        field('Named', 'id', 'string'),
        field('Named', 'name', 'string'),
        method('Pets.get', 'Named'),
      ),
    );
    expect([listed.get('Named'), listed.get('Base')]).toEqual(['Pets.get', 'Pets.get']);
    expect([listed.requiredMember(id), listed.requiredMember(baseName)]).toEqual([undefined, undefined]);
    expect(listed.requiredMember(field('Named', 'name', 'string'))).toBe('Pets.get');
    // A subtype that lists only its own: the others are read off the supertype.
    const own = certainOutputTypes(
      snapshot(
        client,
        ...base,
        type('Named', { extends: ['Base'] }),
        field('Named', 'name', 'string'),
        method('Pets.get', 'Named'),
      ),
    );
    expect([own.requiredMember(id), own.requiredMember(baseName)]).toEqual(['Pets.get', undefined]);
    // Under a part, the part and the subtype's own members both leave out.
    const part = certainOutputTypes(
      snapshot(client, ...base, type('Named', { extends: ['Base'] }), method('Pets.get', 'Omit<Named, "id">')),
    );
    expect([part.requiredMember(id), part.requiredMember(baseName)]).toEqual([undefined, 'Pets.get']);
    // `inputTypes` and `outputTypes` read a supertype whole, as before.
    const whole = snapshot(
      client,
      ...base,
      type('Named', { extends: ['Base'] }),
      field('Named', 'name', 'string'),
      method('Pets.update', 'Named', 'Named'),
    );
    expect(inputTypes(whole).requiredMember(baseName)).toBe('Pets.update');
    expect(outputTypes(whole).requiredMember(baseName)).toBe('Pets.update');
  });

  it('reads the members an object alias records, and not the text it stands for', () => {
    // `type Named = Pet & { name: string }`: the alias lists a `name` that is there.
    const handed = seen(
      type('Named', { extends: ['Pet'], aliasOf: 'Pet & { name: string; }' }),
      field('Named', 'name', 'string'),
      field('Named', 'owner', 'Owner'),
      method('Pets.get', 'Named'),
    );
    expect(handed.requiredMember(field('Named', 'name', 'string'))).toBe('Pets.get');
    expect(handed.requiredMember(NAME)).toBeUndefined();
    expect(handed.get('Owner')).toBe('Pets.get');
    // An alias recorded by name only is read through its text.
    const union = seen(type('Result', { extends: undefined, aliasOf: 'Pet | null' }), method('Pets.get', 'Result'));
    expect(union.requiredMember(NAME)).toBe('Pets.get');
    const callback = seen(
      type('PetHandler', { extends: undefined, aliasOf: '(event: Pet) => void' }),
      method('Pets.on', 'void', 'PetHandler'),
    );
    expect(callback.requiredMember(NAME)).toBe('Pets.on');
    // Under a part, an alias of a function hands out nothing: a part maps members.
    const mapped = seen(
      type('PetMaker', { extends: undefined, aliasOf: '() => Pet' }),
      method('Pets.maker', 'Readonly<PetMaker>'),
    );
    expect(mapped.has('Pet')).toBe(false);
    // Reached whole afterwards, it is read: having every member of it is not having it whole.
    const then = seen(
      type('PetMaker', { extends: undefined, aliasOf: '() => Pet' }),
      method('Pets.frozen', 'Readonly<PetMaker>'),
      method('Pets.maker', 'PetMaker'),
    );
    expect(then.requiredMember(NAME)).toBe('Pets.maker');
  });

  it('reads the members no field lists as members, where their type is reached whole', () => {
    const byId = type('PetsById', { hasUnlistedMembers: true, unlistedMembers: ['[id: string]: Pet'] });
    const fetcher = type('PetFetcher', { hasUnlistedMembers: true, unlistedMembers: ['(id: Owner): Promise<Pet>'] });
    const maker = type('PetMaker', { hasUnlistedMembers: true, unlistedMembers: ['new (owner: Owner): Pet'] });
    // An index signature holds its type; a signature hands out its result and takes its parameters.
    expect(seen(byId, method('Pets.all', 'PetsById')).requiredMember(NAME)).toBe('Pets.all');
    for (const callable of [fetcher, maker]) {
      const returned = seen(callable, method('Pets.get', callable.fqName));
      expect([returned.requiredMember(NAME), returned.get('Owner')]).toEqual(['Pets.get', 'Pets.get']);
      // Taken, it is a callback: what it is handed is read, what it returns is built.
      const taken = certainOutputTypes(
        snapshot(client, type('Pet'), NAME, ...owner, callable, method('Pets.on', 'void', callable.fqName)),
      );
      expect([taken.has('Pet'), taken.get('Owner')], callable.fqName).toEqual([false, 'Pets.on']);
    }
    expect(seen(byId, method('Pets.put', 'void', 'PetsById')).has('Pet')).toBe(false);
    // Under a part there is no signature left to call, and the walk does not say which keys an index keeps.
    for (const returns of ['Readonly<PetFetcher>', 'Partial<PetFetcher>', 'Omit<PetsById, "a">']) {
      const handed = seen(byId, fetcher, method('Pets.get', returns));
      expect(handed.has('Pet'), returns).toBe(false);
    }
    // A generic's parameter stands for its argument there as well.
    const page = type('Dictionary', {
      typeParameters: ['T'],
      hasUnlistedMembers: true,
      unlistedMembers: ['[key: string]: T'],
    });
    expect(seen(page, method('Pets.all', 'Dictionary<Pet>')).requiredMember(NAME)).toBe('Pets.all');
    // A text that is no member, and one that is none this reads.
    for (const text of ['Pet', '<U>(value: U): Pet', '[K in Keys]: Pet', '', 5, null]) {
      const odd = type('Odd', { hasUnlistedMembers: true, unlistedMembers: [text as never] });
      expect(seen(odd, method('Pets.get', 'Odd')).has('Pet'), JSON.stringify(text)).toBe(false);
    }
  });

  describe('a generic the SDK declares', () => {
    const page = [
      type('Page', { typeParameters: ['T'] }),
      field('Page', 'data', 'T[]'),
      field('Page', 'next', '() => Promise<Page<T>>'),
    ];
    const sink = [type('Sink', { typeParameters: ['T'] }), field('Sink', 'accept', '(value: T) => void')];
    const handler = type('Handler', { extends: undefined, typeParameters: ['T'], aliasOf: '(event: T) => void' });
    const maybe = type('Maybe', { extends: undefined, typeParameters: ['T'], aliasOf: 'T | null' });

    it('is followed through its own declaration, each parameter standing for its argument', () => {
      expect(seen(...page, method('Pets.list', 'Promise<Page<Pet>>')).requiredMember(NAME)).toBe('Pets.list');
      expect(seen(...sink, method('Pets.sink', 'Sink<Pet>')).has('Pet')).toBe(false);
      expect(seen(...sink, method('Pets.pipe', 'void', 'Sink<Pet>')).requiredMember(NAME)).toBe('Pets.pipe');
      expect(seen(handler, method('Pets.on', 'void', 'Handler<Pet>')).requiredMember(NAME)).toBe('Pets.on');
      expect(seen(handler, method('Pets.handler', 'Handler<Pet>')).has('Pet')).toBe(false);
      expect(seen(maybe, method('Pets.find', 'Maybe<Pet>')).requiredMember(NAME)).toBe('Pets.find');
      // One generic in another, and an argument that is more than a name.
      expect(seen(...page, maybe, method('Pets.list', 'Page<Maybe<Pet>>')).requiredMember(NAME)).toBe('Pets.list');
      expect(seen(...page, method('Pets.list', 'Page<Pet | null>')).requiredMember(NAME)).toBe('Pets.list');
      expect(seen(...page, method('Pets.list', 'Page<Partial<Pet>>')).requiredMember(NAME)).toBeUndefined();
      expect(seen(...page, method('Pets.list', 'Page<Partial<Pet>>')).member(NAME)).toBe('Pets.list');
    });

    it('is reached itself in the part it stands in, with its members', () => {
      const data = field('Page', 'data', 'T[]');
      const whole = seen(...page, method('Pets.list', 'Page<Pet>'));
      expect([whole.get('Page'), whole.requiredMember(data)]).toEqual(['Pets.list', 'Pets.list']);
      // The page without its `data` still hands out the next one, whole.
      const omitted = seen(...page, method('Pets.list', 'Omit<Page<Pet>, "data">'));
      expect([omitted.get('Page'), omitted.requiredMember(data), omitted.has('Pet')]).toEqual([
        'Pets.list',
        'Pets.list',
        true,
      ]);
      const alone = seen(page[0], data, method('Pets.list', 'Omit<Page<Pet>, "data">'));
      expect([alone.get('Page'), alone.requiredMember(data), alone.has('Pet')]).toEqual([
        'Pets.list',
        undefined,
        false,
      ]);
      const partial = seen(page[0], data, method('Pets.list', 'Partial<Page<Pet>>'));
      expect([partial.member(data), partial.requiredMember(data), partial.requiredMember(NAME)]).toEqual([
        'Pets.list',
        undefined,
        'Pets.list',
      ]);
    });

    it('leads nowhere with its arguments where it does not say which parameter each is', () => {
      const members = [field('Page', 'data', 'T[]')];
      // A class, an older snapshot: no type parameters recorded.
      expect(seen(type('Page'), ...members, method('Pets.list', 'Page<Pet>')).has('Pet')).toBe(false);
      expect(
        seen(symbol('service_accessor', 'Page'), property('Page', 'data', 'T[]'), method('Pets.list', 'Page<Pet>')).has(
          'Pet',
        ),
      ).toBe(false);
      // Another number of arguments than parameters, and a key that is no list of names.
      for (const typeParameters of [['T', 'U'], [], 'T', [5], null] as never[]) {
        const handed = seen(type('Page', { typeParameters }), ...members, method('Pets.list', 'Page<Pet>'));
        expect([handed.get('Page'), handed.has('Pet')], JSON.stringify(typeParameters)).toEqual(['Pets.list', false]);
      }
      // `outputTypes` reads the argument whatever the declaration does with it.
      expect(
        outputTypes(snapshot(client, ...pet, ...owner, ...sink, method('Pets.sink', 'Sink<Pet>'))).has('Pet'),
      ).toBe(true);
    });

    it('takes a type parameter for the argument and not for a type of that name', () => {
      const handed = seen(
        type('T'),
        field('T', 'note', 'string'),
        ...page,
        method('Pets.list', 'Page<Pet>'),
        method('Pets.raw', 'Page'),
      );
      expect(handed.requiredMember(NAME)).toBe('Pets.list');
      // Reached without arguments, the member names the declared `T`.
      expect(handed.get('T')).toBe('Pets.raw');
    });

    it('ends on a generic that hands itself on, as it is and with a larger argument at each step', () => {
      const started = Date.now();
      const nest = [
        type('Nest', { typeParameters: ['T'] }),
        field('Nest', 'inner', 'Nest<T[]>'),
        field('Nest', 'value', 'T'),
      ];
      expect(seen(...nest, method('Pets.get', 'Nest<Pet>')).requiredMember(NAME)).toBe('Pets.get');
      const fork = [
        type('Fork', { typeParameters: ['T'] }),
        field('Fork', 'left', 'Fork<T[]>'),
        field('Fork', 'right', 'Fork<Set<T>>'),
        field('Fork', 'both', 'Fork<T | null>'),
        field('Fork', 'value', 'T'),
      ];
      expect(seen(...fork, method('Pets.get', 'Fork<Pet>')).requiredMember(NAME)).toBe('Pets.get');
      const twice = [
        type('Twice', { typeParameters: ['A', 'B'] }),
        field('Twice', 'swap', 'Twice<B, A>'),
        field('Twice', 'both', 'Twice<A | B, B | A>'),
        field('Twice', 'first', 'A'),
      ];
      expect(seen(...twice, method('Pets.get', 'Twice<string, Pet>')).requiredMember(NAME)).toBe('Pets.get');
      expect(seen(...page, method('Pets.list', 'Page<Page<Page<Pet>>>')).requiredMember(NAME)).toBe('Pets.list');
      expect(Date.now() - started).toBeLessThan(10_000);
    });
  });

  it('ends on types that refer to themselves and to each other, through unions as well', () => {
    const handed = certainOutputTypes(
      snapshot(
        client,
        type('Node'),
        field('Node', 'children', 'Node[]'),
        field('Node', 'next', 'Node | Leaf | null'),
        type('Leaf'),
        field('Leaf', 'parent', 'Node | Leaf'),
        method('Pets.tree', 'Promise<Node | Leaf>'),
      ),
    );
    expect([...handed.keys()].sort()).toEqual(['Leaf', 'Node']);
  });

  it('answers nothing for a symbol that is no member of a type it reached', () => {
    const handed = seen(method('Pets.get', 'Pet'));
    expect(handed.member(field('Other', 'name', 'string'))).toBeUndefined();
    expect(handed.member(symbol('field', 'Pet.name'))).toBeUndefined();
  });

  it('reads no text that is not one', () => {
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
        type('Odd', { extends: value as never, aliasOf: value as never, typeParameters: value as never }),
        symbol('field', 'Odd.member', { ownerFqName: 'Odd', typeRef: value as never }),
        method('Pets.odd', 'Odd<Pet>'),
      ];
      expect(() => certainOutputTypes(snapshot(...symbols)), JSON.stringify(value)).not.toThrow();
      expect(certainOutputTypes(snapshot(...symbols)).has('Pet'), JSON.stringify(value)).toBe(false);
    }
  });
});
