import { describe, it, expect } from 'vitest';
import type { CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import { certainOutputTypes, declaredTypes, inputTypes, outputTypes } from '../../src/compat/type-graph.js';
import { typesPlacedIn, typesTakenIn, withTypeArguments, WHOLE_TYPE } from '../../src/compat/type-names.js';
import type { Alternatives, TypePart } from '../../src/compat/type-names.js';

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
    // `Partial` and `Readonly` map each member of a union. `Pick` and `Omit` take the keys
    // every member has, as one object type that is none of the members.
    ['Partial<Pet | null>', '+Pet{less  optional}'],
    ['Readonly<Pet | Owner>', '+Pet{less } +Owner{less }'],
    ['Pick<Pet | Owner, "name">', ''],
    ['Omit<Pet | null, "id">', ''],
    ['Partial<Omit<Pet | Owner, "id">>', ''],
    ['Omit<(Pet | Owner), "id">[]', ''],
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

  /** What a name stands with: the declared types, the object types written in place, and `?` where one does not say. */
  const company = (
    found: { beside?: Alternatives; amid?: Pick<Alternatives, 'types' | 'written'> },
    of: 'beside' | 'amid',
  ) => {
    const others = found[of];
    const written = (others?.written ?? []).map(
      (members) =>
        `{${[...members].map(([name, member]) => `${name}${member.optional ? '?' : ''}: ${member.type}`).join('; ')}}`,
    );
    const names = (others?.types ?? []).map((other) => `${other.name}${partText(other.part)}`);
    // An intersection among the members of a union is one alternative: its operands in parentheses.
    const joint = (of === 'beside' ? (found.beside?.joint ?? []) : []).map(
      (group) =>
        `(${[
          ...group.types.map((other) => `${other.name}${partText(other.part)}`),
          ...group.written.map((members) => `{${[...members.keys()].join('; ')}}`),
        ].join(' & ')})`,
    );
    return [...names, ...written, ...joint, ...(found.beside?.opaque === true && of === 'beside' ? ['?'] : [])].join(
      ', ',
    );
  };

  it('says what each declared type of a union stands beside', () => {
    const beside = (text: string) =>
      typesPlacedIn(text, { declares })
        .filter(({ name }) => declares(name))
        .map((found) => `${found.name}${partText(found.part)}: ${company(found, 'beside')}`);
    expect(beside('Pet')).toEqual(['Pet: ']);
    expect(beside('Pet | Owner')).toEqual(['Pet: Owner', 'Owner: Pet']);
    expect(beside('Pet | Partial<Pet>')).toEqual(['Pet: Pet{less  optional}', 'Pet{less  optional}: Pet']);
    // One union, however it is grouped, and whatever part or generic a member stands under.
    expect(beside('(Pet | Owner) | Page<Pet>')).toEqual(['Pet: Owner, Page', 'Owner: Pet, Page', 'Page: Pet, Owner']);
    expect(beside('Readonly<Pet | Owner>')).toEqual(['Pet{less }: Owner{less }', 'Owner{less }: Pet{less }']);
    // An object type written in place stands there by its members.
    expect(beside('Pet | { id?: string; name?: string; }')).toEqual(['Pet: {id?: string; name?: string}']);
    expect(beside('Pet | Owner | { kind: "draft"; }')).toEqual([
      'Pet: Owner, {kind: "draft"}',
      'Owner: Pet, {kind: "draft"}',
    ]);
    // A value that is told from an object by its kind stands beside nothing.
    for (const told of ['null', 'undefined', 'string', 'number', 'true', '"none"', '404', 'void', 'never']) {
      expect(beside(`Pet | ${told}`), told).toEqual(['Pet: ']);
    }
    for (const told of [
      'string[]',
      'readonly Owner[]',
      '[Owner, string]',
      '(() => Owner)',
      'Promise<Owner>',
      'Map<string, Owner>',
    ]) {
      expect(beside(`Pet | ${told}`)[0], told).toBe('Pet: ');
    }
    // Anything else does not say which members it has.
    for (const opaque of [
      'Date',
      'T',
      'object',
      'unknown',
      'Record<string, string>',
      '{ [key: string]: string; }',
      '{ save(): void; }',
      'WritableStream<Owner>',
      'Partial<{ name: string; }>',
      'Pick<Owner, Keys>',
      '(Owner & Promise<Pet>)',
      'Owner["pet"]',
    ]) {
      expect(beside(`Pet | ${opaque}`)[0], opaque).toBe('Pet: ?');
    }
    expect(beside('Pet | Owner | Date')).toEqual(['Pet: Owner, ?', 'Owner: Pet, ?']);
    // What a member of the union holds is not beside the other members, and is read only where
    // it is all a reader finds there: beside values that are no objects.
    expect(beside('Pet[] | null')).toEqual(['Pet: ']);
    expect(beside('{ pet: Pet | Owner; } | undefined')).toEqual(['Pet: Owner', 'Owner: Pet']);
    expect(beside('Pet[] | Promise<Owner>')).toEqual([]);
    expect(beside('Pet[] | Owner[]')).toEqual([]);
    expect(beside('{ pet: Pet | Owner; } | Page')).toEqual(['Page: {pet: Pet | Owner}']);
    // A type beside one that holds values stands beside a value of another kind, which may be its own.
    expect(typesPlacedIn('Pet | Owner[]', { declares })[0].beside).toEqual({
      types: [],
      written: [],
      joint: [],
      opaque: false,
      held: true,
    });
    expect(typesPlacedIn('Pet | null', { declares })[0].beside).toBeUndefined();
    // A path is one member, with its segments.
    expect(beside('models.Pet | Owner')).toEqual(['Pet: Owner', 'Owner: models.Pet, models, Pet']);
  });

  it('places the declared types of an intersection, each amid the others and the object types written in place', () => {
    const amid = (text: string) =>
      typesPlacedIn(text, { declares })
        .filter(({ name }) => declares(name))
        .map((found) => `${found.name}${partText(found.part)}: ${company(found, 'amid')}`);
    expect(amid('Pet')).toEqual(['Pet: ']);
    expect(amid('Pet & Owner')).toEqual(['Pet: Owner', 'Owner: Pet']);
    expect(amid('Pet & { name: string; tag?: string; }')).toEqual(['Pet: {name: string; tag?: string}']);
    expect(amid('Promise<(Pet & Owner)[]>')).toEqual(['Pet: Owner', 'Owner: Pet']);
    expect(amid('Partial<Pet> & Readonly<Owner> & { id: string; }')).toEqual([
      'Pet{less  optional}: Owner{less }, {id: string}',
      'Owner{less }: Pet{less  optional}, {id: string}',
    ]);
    expect(amid('Page<Pet> & Owner')).toEqual(['Page: Owner', 'Owner: Page']);
    // In a union, each stands beside the union's other members as well, and
    // not beside what it stands amid: that is part of it, and no alternative.
    // The intersection is one alternative of that union: its operands stay together.
    const beside = (text: string) =>
      typesPlacedIn(text, { declares })
        .filter(({ name }) => declares(name))
        .map((found) => `${found.name}: ${found.beside === undefined ? 'alone' : company(found, 'beside')}`);
    expect(beside('(Pet & Owner) | Page')).toEqual(['Pet: Page', 'Owner: Page', 'Page: (Pet & Owner)']);
    expect(beside('(Pet & Owner) | null')).toEqual(['Pet: alone', 'Owner: alone']);
    expect(beside('(Pet & Partial<Pet>) | (Owner & Page)')).toEqual([
      'Pet: (Owner & Page)',
      'Pet: (Owner & Page)',
      'Owner: (Pet & Pet{less  optional})',
      'Page: (Pet & Pet{less  optional})',
    ]);
    expect(beside('Pet | (Owner & Page) | (Owner & Page<Pet>)')).toEqual([
      'Pet: (Owner & Page), (Owner & Page)',
      'Owner: Pet, (Owner & Page)',
      'Page: Pet, (Owner & Page)',
      'Owner: Pet, (Owner & Page)',
      'Page: Pet, (Owner & Page)',
    ]);
    // An object type written in place is an operand as a declared type is.
    expect(beside('Pet | (Owner & { id?: string; })')).toEqual(['Pet: (Owner & {id})', 'Owner: Pet']);
    expect(beside('Pet | ({ name?: string; } & { id?: string; })')).toEqual(['Pet: ({name} & {id})']);
    // An intersection that is not read does not say which members it has.
    expect(beside('Pet | (Owner & Date)')).toEqual(['Pet: ?']);
    expect(beside('Pet | (Owner & (Page | Date))')).toEqual(['Pet: ?']);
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
      'Pet & Date',
    ]) {
      expect(
        typesPlacedIn(text, { declares }).filter(({ name }) => declares(name)),
        text,
      ).toEqual([]);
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

  it('says which names are the value of the text, and which are held by that value', () => {
    const where = (text: string, options: { part?: TypePart; member?: boolean } = {}) =>
      typesPlacedIn(text, { declares, ...options })
        .filter(({ name }) => declares(name))
        .map((found) => `${found.nested === true ? 'in ' : ''}${found.name}`)
        .join(', ');
    // The value itself, whole or in part.
    expect(where('Pet')).toBe('Pet');
    expect(where('(Pet)')).toBe('Pet');
    expect(where('Pet | null')).toBe('Pet');
    expect(where('Pet | Owner')).toBe('Pet, Owner');
    expect(where('Pet & Owner')).toBe('Pet, Owner');
    expect(where('Pet & { owner: Owner; }')).toBe('Pet');
    expect(where('Partial<Pet>')).toBe('Pet');
    expect(where('Readonly<Pet | Owner>')).toBe('Pet, Owner');
    expect(where('Omit<Pet, "id">')).toBe('Pet');
    expect(where('Pet', { part: { keys: new Set(['id']), only: true, optional: false } })).toBe('Pet');
    // A generic of the SDK is the value, and what becomes of its arguments is its own to say.
    expect(where('Page<Pet[]>')).toBe('Page');
    // What the value holds.
    expect(where('Pet[]')).toBe('in Pet');
    expect(where('readonly Pet[]')).toBe('in Pet');
    expect(where('[Pet, Owner]')).toBe('in Pet, in Owner');
    expect(where('{ pet: Pet; }')).toBe('in Pet');
    expect(where('{ [key: string]: Pet; }')).toBe('in Pet');
    expect(where('{ find(owner: Owner): Pet; }')).toBe('in Owner, in Pet');
    expect(where('() => Pet')).toBe('in Pet');
    expect(where('(owner: Owner) => Pet')).toBe('in Owner, in Pet');
    expect(where('Promise<Pet>')).toBe('in Pet');
    expect(where('Record<string, Pet>')).toBe('in Pet');
    expect(where('Map<Owner, Pet>')).toBe('in Owner, in Pet');
    // Each name where it stands, and held for good once it is.
    expect(where('Owner[] | null')).toBe('in Owner');
    expect(where('Promise<Readonly<Owner>> | undefined')).toBe('in Owner');
    // What a member of a union holds is read beside values that are no objects, and nothing else.
    expect(where('Pet | Owner[]')).toBe('Pet');
    expect(where('Partial<Pet> | Promise<Readonly<Owner>>')).toBe('Pet');
    expect(where('Pet[] | Owner[]')).toBe('');
    expect(where('(() => Pet) | (() => Owner)')).toBe('');
    expect(where('Record<string, Pet> | { [key: string]: Owner; }')).toBe('');
    // Object types written in place, member by member: read where the others have none of
    // that name or give it the same type.
    expect(where('{ kind: "a"; pet: Pet; } | { kind: "b"; owner: Owner; }')).toBe('in Pet, in Owner');
    expect(where('{ a: Pet; x: number; } | { a: Pet; y: number; }')).toBe('in Pet, in Pet');
    expect(where('{ a: Pet; } | { a: Owner; }')).toBe('');
    expect(where('{ a: Pet; } | { [key: string]: Owner; }')).toBe('');
    expect(where('{ a: Pet; } | Owner')).toBe('Owner');
    expect(where('{ a: Pet; } | Date')).toBe('');
    expect(where('{ a: Pet; } | string[]')).toBe('');
    expect(where('(Pet | Owner)[]')).toBe('in Pet, in Owner');
    expect(where('(Pet & Owner)[]')).toBe('in Pet, in Owner');
    expect(where('Promise<Page<Pet>>')).toBe('in Page');
    // A member no field lists is a member.
    expect(where('[key: string]: Pet', { member: true })).toBe('in Pet');
    expect(where('(owner: Owner): Pet', { member: true })).toBe('in Owner, in Pet');
  });

  it('says under which member of an object type written in place a name is held', () => {
    const under = (text: string, options: { member?: boolean } = {}) =>
      typesPlacedIn(text, { declares, ...options })
        .filter(({ name }) => declares(name))
        .map((found) => `${found.name}@${found.under === true ? '*' : (found.under ?? '-')}`)
        .join(' ');
    expect(under('{ value: Owner; }')).toBe('Owner@value');
    expect(under('{ value?: Owner; readonly pet: Pet; }')).toBe('Owner@value Pet@pet');
    expect(under('{ find(owner: Owner): Pet; }')).toBe('Owner@find Pet@find');
    expect(under('{ value: Owner; } | null')).toBe('Owner@value');
    // Under the member of the text's own value, however deep it is held there.
    expect(under('{ value: { deep: Owner[]; }; }')).toBe('Owner@value');
    // A member without a name: an index signature holds its type under every key.
    expect(under('{ [key: string]: Owner; }')).toBe('Owner@*');
    expect(under('[key: string]: Owner', { member: true })).toBe('Owner@*');
    expect(under('(event: Pet): Owner', { member: true })).toBe('Pet@* Owner@*');
    // What an array, a promise or a function holds is under no member's name, whatever it holds in turn.
    for (const text of ['Owner[]', '{ value: Owner; }[]', 'Promise<{ value: Owner; }>', '() => Owner', 'Owner']) {
      expect(under(text), text).toBe('Owner@-');
    }
  });

  it('reads a text taken in part for the names at its top, and nothing else of it', () => {
    const name: TypePart = { keys: new Set(['name']), only: true, optional: false };
    expect(placed('Pet', name)).toBe('+Pet{only name}');
    // A part that takes keys takes them off a union as one object type (`Pick<Pet | Owner, "name">`).
    expect(placed('Pet | Owner', name)).toBe('');
    expect(placed('Pet | null', name)).toBe('');
    expect(placed('Pet | Owner', { keys: new Set(), only: false, optional: true })).toBe(
      '+Pet{less  optional} +Owner{less  optional}',
    );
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
/** A type whose members the snapshot records, as the `nodeExtractor` writes an interface: with
 *  its supertypes, and saying that its fields are all a value carries. */
const type = (name: string, extra: Partial<CompatSymbol> = {}) =>
  symbol('alias', name, { extends: [], hasUnlistedMembers: false, ...extra });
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

  describe('a type handed out beside the other members of a union', () => {
    const ownerField = field('Pet', 'owner', 'Owner');
    // Each has every member a `Pet` lists, so no member tells a `Pet` from it.
    const others = [
      type('Draft'),
      field('Draft', 'name', 'string', { optional: true }),
      field('Draft', 'owner', 'Owner', { optional: true }),
      type('Twin'),
      field('Twin', 'name', 'string'),
      field('Twin', 'owner', 'Owner'),
      type('Loose'),
      field('Loose', 'name', 'string | undefined'),
      field('Loose', 'owner', 'Owner'),
      type('Adopted'),
      field('Adopted', 'name', 'string'),
      field('Adopted', 'owner', 'Shelter'),
      type('Shelter'),
      field('Shelter', 'email', 'string', { optional: true }),
      // And these a reader tells from a `Pet`, or cannot be asked.
      type('Named'),
      field('Named', 'name', 'string', { optional: true }),
      type('Unsaid', { hasUnlistedMembers: undefined }),
      field('Unsaid', 'name', 'string'),
      type('Either', { extends: undefined, hasUnlistedMembers: undefined, aliasOf: 'Draft | null' }),
      symbol('service_accessor', 'PetClass'),
      property('PetClass', 'name', 'string | undefined'),
      symbol('enum', 'Status'),
    ];
    /** Through `Pets.get`: `Pet.name` at all, `Pet.name` as one that is there, `Pet.owner` as one, and `Owner`. */
    const through = (returns: string, ...more: CompatSymbol[]) => {
      const handed = seen(...others, ...more, method('Pets.get', returns));
      return [
        handed.member(NAME) !== undefined,
        handed.requiredMember(NAME) !== undefined,
        handed.requiredMember(ownerField) !== undefined,
        handed.has('Owner'),
      ].map((yes) => (yes ? 'yes' : 'no'));
    };
    const ALL = ['yes', 'yes', 'yes', 'yes'];
    const NONE = ['yes', 'no', 'no', 'no'];

    it('counts on every member beside a value a reader tells from it by its kind', () => {
      for (const returns of [
        'Pet | null',
        'Pet | undefined | string | 404 | "none"',
        'Pet | Pet[]',
        'Pet | (() => void)',
        'Pet | Promise<string>',
        'Pet | PetClass',
        'Pet | Status',
      ]) {
        expect(through(returns), returns).toEqual(ALL);
      }
    });

    it('counts on every member beside a type a member tells it from', () => {
      // `Named` has no `owner`: `'owner' in value` is a `Pet`.
      expect(through('Pet | Named')).toEqual(ALL);
      expect(through('Pet | { name?: string; }')).toEqual(ALL);
      expect(through('Pet | Omit<Draft, "owner">')).toEqual(ALL);
      expect(through('Pet | Pick<Pet, "owner">')).toEqual(ALL);
    });

    it('counts on a member beside a type it is not told from only where that type hands the same member out alike', () => {
      // The same members, each required and of the same type.
      expect(through('Pet | Twin')).toEqual(ALL);
      expect(through('Pet | { name: string; owner: Owner; }')).toEqual(ALL);
      // A member that may be left out there, by the type or by the part it stands in.
      expect(through('Pet | Draft')).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Pet | Partial<Pet>')).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Partial<Pet> | Pet')).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Pet | Partial<Twin>')).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Pet | { name?: string; owner?: Owner; }')).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Promise<(Pet | Draft)[]>')).toEqual(['yes', 'no', 'no', 'yes']);
      // A member of another type there: what the two hand out is not one type.
      expect(through('Pet | Loose')).toEqual(['yes', 'no', 'yes', 'yes']);
      expect(through('Pet | { name: string | undefined; owner: Owner; }')).toEqual(['yes', 'no', 'yes', 'yes']);
      // `owner` is a `Shelter` there: what a reader finds under it is an `Owner` beside a `Shelter`.
      expect(through('Pet | Adopted')).toEqual(['yes', 'yes', 'no', 'yes']);
      expect(through('Pet | { name: string; owner: { email?: string; }; }')).toEqual(['yes', 'yes', 'no', 'yes']);
    });

    it('reads the type of a member beside what the types it is not told from give the member', () => {
      const email = field('Owner', 'email', 'string');
      const emailThrough = (returns: string, ...more: CompatSymbol[]) =>
        seen(...others, ...more, method('Pets.get', returns)).requiredMember(email) !== undefined;
      // An `Owner` beside a `Shelter` whose `email` may be missing, and one that requires it alike.
      expect(emailThrough('Pet | Adopted')).toBe(false);
      expect(seen(...others, method('Pets.get', 'Pet | Adopted')).has('Shelter')).toBe(true);
      expect(emailThrough('Pet | { name: string; owner: { email?: string; }; }')).toBe(false);
      expect(emailThrough('Pet | { name: string; owner: { email: string; }; }')).toBe(true);
      const kennel = [
        type('Boarded'),
        field('Boarded', 'name', 'string'),
        field('Boarded', 'owner', 'Kennel'),
        type('Kennel'),
        field('Kennel', 'email', 'string'),
      ];
      expect(emailThrough('Pet | Boarded', ...kennel)).toBe(true);
      // The same type there, and the member's type stands alone.
      expect(emailThrough('Pet | Twin')).toBe(true);
      expect(emailThrough('Pet | Draft')).toBe(true);
      // What the other gives the member is neither a declared type nor an object type: the `Pet`'s
      // is not followed. (What the other holds under it is the other's own to hand out.)
      for (const text of ['Shelter | null', 'Shelter[]', 'Promise<Shelter>', 'Unknown', '{ [key: string]: string; }']) {
        const handed = seen(...others, method('Pets.get', `Pet | { name: string; owner: ${text}; }`));
        expect(handed.has('Owner'), text).toBe(false);
      }
      // Nor is what the other holds under it, which a reader finds beside the `Pet`'s.
      const beside = (returns: string) => seen(...others, method('Pets.get', returns)).has('Owner');
      expect(beside('Pet | { name: string; owner: Owner | null; }')).toBe(false);
      expect(beside('{ name: string; owner: Owner | null; } | null')).toBe(true);
    });

    it('takes an intersection beside the type for one alternative, with the members of all its operands', () => {
      const operands = [
        type('Ownerless'),
        field('Ownerless', 'name', 'string', { optional: true }),
        type('Nameless'),
        field('Nameless', 'owner', 'Owner', { optional: true }),
        type('NameRequired'),
        field('NameRequired', 'name', 'string'),
        type('Lettered'),
        field('Lettered', 'name', '"a" | "b"'),
        type('Tagged'),
        field('Tagged', 'tag', 'string'),
      ];
      const loose = [
        type('LetteredLoose'),
        field('LetteredLoose', 'name', '"a" | "b"', { optional: true }),
        type('Undefined'),
        field('Undefined', 'name', 'string | undefined'),
        type('NumberOrUndefined'),
        field('NumberOrUndefined', 'name', 'number | undefined'),
      ];
      // Each operand has no member of one name of `Pet`. The intersection has both, each optional.
      expect(through('Pet | (Ownerless & Nameless)', ...operands)).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Pet | (Nameless & Ownerless & Tagged)', ...operands)).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Promise<(Pet | (Ownerless & Nameless))[] | null>', ...operands)).toEqual([
        'yes',
        'no',
        'no',
        'yes',
      ]);
      expect(through('Pet | (Ownerless & { owner?: Owner; })', ...operands)).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Pet | ({ name?: string; } & { owner?: Owner; })', ...operands)).toEqual([
        'yes',
        'no',
        'no',
        'yes',
      ]);
      // A member is required if one operand requires it, whatever the others say.
      expect(through('Pet | (NameRequired & Nameless)', ...operands)).toEqual(['yes', 'yes', 'no', 'yes']);
      expect(through('Pet | (NameRequired & Ownerless & Nameless)', ...operands)).toEqual(['yes', 'yes', 'no', 'yes']);
      expect(through('Pet | ({ name: string; } & { owner: Owner; })', ...operands)).toEqual(ALL);
      // An intersection with no member of one name of `Pet` is told from it.
      expect(through('Pet | (Ownerless & Tagged)', ...operands)).toEqual(ALL);
      // Operands that give the member different types: the member is required if one operand
      // requires it, whatever the types. `Pet.name` counts if one operand requires the member
      // and gives it the text of `Pet.name`: only that operand makes the value a `string`.
      expect(through('Pet | (NameRequired & Lettered & Nameless)', ...operands)).toEqual(['yes', 'yes', 'no', 'yes']);
      expect(through('Pet | (NameRequired & Undefined & Nameless)', ...operands, ...loose)).toEqual([
        'yes',
        'yes',
        'no',
        'yes',
      ]);
      // The operand with the text `string` lets the member be absent. The operand that requires
      // the member gives it another text.
      const ANOTHER = ['yes', 'no', 'no', 'yes'];
      expect(through('Pet | (Ownerless & Lettered & Nameless)', ...operands)).toEqual(ANOTHER);
      expect(through('Pet | (Ownerless & Undefined & Nameless)', ...operands, ...loose)).toEqual(ANOTHER);
      expect(through('Pet | (Ownerless & NumberOrUndefined & Nameless)', ...operands, ...loose)).toEqual(ANOTHER);
      expect(through('Pet | (Partial<NameRequired> & Lettered & Nameless)', ...operands)).toEqual(ANOTHER);
      expect(through('Pet | (Ownerless & LetteredLoose & Nameless)', ...operands, ...loose)).toEqual([
        'yes',
        'no',
        'no',
        'yes',
      ]);
      // Two texts, each of which lets the value be `undefined`: a reader lets the value be absent already.
      expect(through('Pet | (Undefined & NumberOrUndefined & Nameless)', ...operands, ...loose)).toEqual([
        'yes',
        'no',
        'no',
        'yes',
      ]);
      // A literal that one operand requires tells the intersection from a type with another literal.
      const kinds = [
        type('Cat'),
        field('Cat', 'kind', '"cat"'),
        field('Cat', 'name', 'string'),
        type('Other'),
        field('Other', 'kind', '"other"'),
        field('Other', 'name', 'string', { optional: true }),
        type('Kinded'),
        field('Kinded', 'kind', 'string'),
      ];
      const catName = field('Cat', 'name', 'string');
      const cat = (returns: string) =>
        seen(...operands, ...kinds, method('Pets.get', returns)).requiredMember(catName) !== undefined;
      expect(cat('Cat | (Other & Kinded)')).toBe(true);
      expect(cat('Cat | (Other & Nameless)')).toBe(true);
      // Without the literal, no member tells the two apart, and `name` can be absent there.
      expect(cat('Cat | (Kinded & { name?: string; })')).toBe(false);
      // An operand that does not say which members it has.
      expect(through('Pet | (Ownerless & Unsaid)', ...operands)).toEqual(NONE);
      expect(through('Pet | (Ownerless & PetClass)', ...operands)).toEqual(NONE);
      // The type of a member stands beside what the intersection gives the member.
      const email = field('Owner', 'email', 'string');
      const held = [type('Held'), field('Held', 'owner', 'Shelter')];
      const handed = seen(...others, ...operands, ...held, method('Pets.get', 'Pet | (Held & Ownerless)'));
      expect([handed.requiredMember(NAME), handed.requiredMember(email), handed.has('Shelter')]).toEqual([
        undefined,
        undefined,
        true,
      ]);
    });

    it('counts on nothing beside a type that does not say which members it has', () => {
      for (const returns of [
        'Pet | Unsaid',
        'Pet | Date',
        'Pet | T',
        'Pet | Record<string, string>',
        'Pet | { [key: string]: string | undefined; }',
        'Pet | WritableStream<string>',
        'Pet | Twin | Date',
      ]) {
        expect(through(returns), returns).toEqual(NONE);
      }
      // An alias recorded by name does not say either, and is read for what it
      // stands for in turn: a `Draft` that hands out the `owner` a `Pet` does.
      expect(through('Pet | Either')).toEqual(['yes', 'no', 'no', 'yes']);
    });

    it('reads what a type inherits and what an alias stands for in the company the type stands in', () => {
      const same = type('Same', { extends: undefined, hasUnlistedMembers: undefined, aliasOf: 'Pet' });
      expect(through('Same | Draft', same)).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Same | Twin', same)).toEqual(ALL);
      expect(through('Same | Date', same)).toEqual(NONE);
      // An alias of the union itself.
      const either = type('PetOrDraft', { extends: undefined, hasUnlistedMembers: undefined, aliasOf: 'Pet | Draft' });
      expect(through('PetOrDraft', either)).toEqual(['yes', 'no', 'no', 'yes']);
      // A subtype that lists nothing of its own: the supertype's members are the ones read.
      const kitten = type('Kitten', { extends: ['Pet'] });
      expect(through('Kitten | Draft', kitten)).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Kitten | null', kitten)).toEqual(ALL);
    });

    it('says what an alias or a subtype stands beside of the names that are its value, and of none that value holds', () => {
      const alias = (aliasOf: string) => type('Alias', { extends: undefined, hasUnlistedMembers: undefined, aliasOf });
      const UNREAD = ['no', 'no', 'no', 'no'];
      // What the alias's value holds is a `Pet` as declared, and no `Draft` the alias stands beside.
      // It is read where a reader knows it holds the alias: beside values that are no objects.
      // An alias has no member to be told by, and an array is not told from another array.
      for (const aliasOf of ['Pet[]', 'readonly Pet[]', '[Pet, Pet]', 'Promise<Pet>', '() => Pet', '{ pet: Pet; }']) {
        expect(through('Alias | null', alias(aliasOf)), aliasOf).toEqual(ALL);
        expect(through('Promise<Alias | undefined>', alias(aliasOf)), aliasOf).toEqual(ALL);
        expect(through('Alias | Draft', alias(aliasOf)), aliasOf).toEqual(UNREAD);
        expect(through('Alias | Draft[]', alias(aliasOf)), aliasOf).toEqual(UNREAD);
        expect(through('Alias | Date', alias(aliasOf)), aliasOf).toEqual(UNREAD);
      }
      // One or many: the one stands beside the `Draft`.
      expect(through('Alias | Draft', alias('Pet | null'))).toEqual(['yes', 'no', 'no', 'yes']);
      expect(through('Alias | Draft', alias('Pet | Pet[]'))).toEqual(['yes', 'no', 'no', 'yes']);
      // What a subtype extends.
      const list = type('PetList', { extends: ['Array<Pet>'] });
      expect(through('PetList | null', list)).toEqual(ALL);
      expect(through('PetList | Draft', list)).toEqual(UNREAD);
      // A type with a member of its own is told from the `Draft` by it, and what it holds beside
      // its named members is read.
      const counted = [
        type('Counted', { hasUnlistedMembers: true, unlistedMembers: ['[index: number]: Pet'] }),
        field('Counted', 'total', 'number'),
      ];
      expect(through('Counted | Draft', ...counted)).toEqual(ALL);
      // Beside an array, a type that may be one (it does not say that its named members are all
      // a value carries) is an array among arrays. A type of named members is told from it.
      expect(through('Counted | Draft[]', ...counted)).toEqual(UNREAD);
      expect(through('Pet | Draft[]')).toEqual(ALL);
    });

    it('counts on a member through another way that hands the type alone, and in another text', () => {
      const two = seen(...others, method('Pets.find', 'Pet | Draft'), method('Pets.get', 'Pet'));
      expect([two.member(NAME), two.requiredMember(NAME)]).toEqual(['Pets.find', 'Pets.get']);
      expect(through('{ pet: Pet; draft: Draft; }')).toEqual(ALL);
    });
  });

  it('tells two members of a union apart by a member only one has, or by a literal both require', () => {
    const cat = [type('Cat'), field('Cat', 'kind', '"cat"'), field('Cat', 'name', 'string')];
    const name = field('Cat', 'name', 'string');
    const through = (other: CompatSymbol[], returns = 'Cat | Other') =>
      certainOutputTypes(snapshot(client, ...cat, ...other, method('Pets.get', returns))).requiredMember(name);
    const optionalName = field('Other', 'name', 'string', { optional: true });
    // No member to tell them apart by: every member of the one is a member of the other.
    expect(through([type('Other'), field('Other', 'kind', 'string'), optionalName])).toBeUndefined();
    expect(through([type('Other'), field('Other', 'kind', '"cat" | "dog"'), optionalName])).toBeUndefined();
    expect(through([type('Other'), field('Other', 'kind', '"dog"', { optional: true }), optionalName])).toBeUndefined();
    // A member with no literal in common, in either quotes; a number; a boolean.
    expect(through([type('Other'), field('Other', 'kind', '"dog"'), optionalName])).toBe('Pets.get');
    expect(through([type('Other'), field('Other', 'kind', "'dog' | 'bird'"), optionalName])).toBe('Pets.get');
    expect(through([type('Other'), field('Other', 'kind', "'cat'"), optionalName])).toBeUndefined();
    expect(through([type('Other'), field('Other', 'kind', '1'), optionalName])).toBe('Pets.get');
    expect(through([type('Other'), field('Other', 'kind', 'false'), optionalName])).toBe('Pets.get');
    expect(through([], 'Cat | { kind: "dog"; name?: string; }')).toBe('Pets.get');
    expect(through([], 'Cat | { kind: "cat"; name?: string; }')).toBeUndefined();
    // A member the other does not have at all: `'kind' in value`.
    expect(through([type('Other'), optionalName])).toBe('Pets.get');
    expect(through([type('Other'), field('Other', 'kind', 'string'), optionalName], 'Cat | Omit<Other, "kind">')).toBe(
      'Pets.get',
    );
    // Not where the snapshot does not say the fields are all the other has, or it inherits from a type it does not record.
    expect(through([type('Other', { hasUnlistedMembers: undefined }), optionalName])).toBeUndefined();
    expect(through([type('Other', { extends: ['Elsewhere'] }), optionalName])).toBeUndefined();
    expect(through([type('Other', { hasUnlistedMembers: true }), optionalName])).toBeUndefined();
    // An inherited member counts as the other's.
    expect(
      through([type('Base'), field('Base', 'kind', 'string'), type('Other', { extends: ['Base'] }), optionalName]),
    ).toBeUndefined();
    // One type in two parts is told from itself only by a member one part leaves out.
    expect(through([], 'Cat | Partial<Cat>')).toBeUndefined();
    expect(through([], 'Cat | Partial<Pick<Cat, "name">>')).toBe('Pets.get');
    // A member of the type whose optionality is not recorded is not one to tell by.
    const unrecorded = [
      type('Cat'),
      symbol('field', 'Cat.kind', { ownerFqName: 'Cat', typeRef: { name: '"cat"' } }),
      name,
    ];
    expect(
      certainOutputTypes(
        snapshot(
          client,
          ...unrecorded,
          type('Other'),
          field('Other', 'kind', '"dog"'),
          optionalName,
          method('Pets.get', 'Cat | Other'),
        ),
      ).requiredMember(name),
    ).toBeUndefined();
  });

  describe('a type handed out amid the other members of an intersection', () => {
    const ownerField = field('Pet', 'owner', 'Owner');
    const others = [
      type('Named'),
      field('Named', 'name', 'string'),
      type('Nicknamed'),
      field('Nicknamed', 'name', 'string', { optional: true }),
      type('Tagged'),
      field('Tagged', 'tag', 'string'),
      type('Owned'),
      field('Owned', 'owner', 'Owner'),
      type('Sheltered'),
      field('Sheltered', 'owner', 'Shelter'),
      type('Shelter'),
      field('Shelter', 'email', 'string'),
      type('Unsaid', { hasUnlistedMembers: undefined }),
      symbol('service_accessor', 'PetClass'),
    ];
    /** Through `Pets.get`: `Pet.name` at all, `Pet.name` as declared, `Pet.owner` as declared, and `Owner`. */
    const through = (returns: string, ...more: CompatSymbol[]) => {
      const handed = seen(...others, ...more, method('Pets.get', returns));
      return [
        handed.member(NAME) !== undefined,
        handed.requiredMember(NAME) !== undefined,
        handed.requiredMember(ownerField) !== undefined,
        handed.has('Owner'),
      ].map((yes) => (yes ? 'yes' : 'no'));
    };
    const ALL = ['yes', 'yes', 'yes', 'yes'];

    it('reads every member as declared amid types that declare none of its members', () => {
      expect(through('Pet & Tagged')).toEqual(ALL);
      expect(through('Promise<Pet & Tagged>')).toEqual(ALL);
      expect(through('Pet & { requestId: string; }')).toEqual(ALL);
      expect(through('Pet & Omit<Named, "name">')).toEqual(ALL);
      // The other members are reached as well, each amid the rest.
      expect(seen(...others, method('Pets.get', 'Pet & Tagged')).requiredMember(field('Tagged', 'tag', 'string'))).toBe(
        'Pets.get',
      );
    });

    it('does not count on a member another member of the intersection requires: it is there whatever the type says', () => {
      expect(through('Pet & Named')).toEqual(['yes', 'no', 'yes', 'yes']);
      expect(through('Pet & { name: string; }')).toEqual(['yes', 'no', 'yes', 'yes']);
      expect(through('Pet & Tagged & Named')).toEqual(['yes', 'no', 'yes', 'yes']);
      // One that lets it be left out does not hold it there.
      expect(through('Pet & Nicknamed')).toEqual(ALL);
      expect(through('Pet & { name?: string; }')).toEqual(ALL);
      expect(through('Pet & Partial<Named>')).toEqual(ALL);
    });

    it('reads the type of a member amid what the other members of the intersection give the member', () => {
      const email = field('Owner', 'email', 'string');
      const emailThrough = (returns: string, ...more: CompatSymbol[]) =>
        seen(...others, ...more, method('Pets.get', returns)).requiredMember(email) !== undefined;
      // `owner` is an `Owner` and more: its `email` is there whatever `Owner` says.
      expect(through('Pet & { owner: { email: string; }; }')).toEqual(['yes', 'yes', 'no', 'yes']);
      expect(emailThrough('Pet & { owner: { email: string; }; }')).toBe(false);
      expect(through('Pet & Sheltered')).toEqual(['yes', 'yes', 'no', 'yes']);
      expect(emailThrough('Pet & Sheltered')).toBe(false);
      expect(through('Pet & { owner?: { email: string; }; }')).toEqual(ALL);
      expect(emailThrough('Pet & { owner?: { email: string; }; }')).toBe(false);
      // More that says nothing of `email`, or lets it be left out, leaves it as `Owner` declares it.
      expect(emailThrough('Pet & { owner: { tag: string; }; }')).toBe(true);
      expect(emailThrough('Pet & { owner: { email?: string; }; }')).toBe(true);
      // The same type again changes nothing of it.
      expect(through('Pet & Owned')).toEqual(['yes', 'yes', 'no', 'yes']);
      expect(emailThrough('Pet & Owned')).toBe(true);
      expect(through('Pet & { owner?: Owner; }')).toEqual(ALL);
      // Two levels down.
      const address = [type('Address'), field('Address', 'city', 'string'), field('Owner', 'address', 'Address')];
      const city = field('Address', 'city', 'string');
      const cityThrough = (returns: string) =>
        seen(...others, ...address, method('Pets.get', returns)).requiredMember(city) !== undefined;
      expect(cityThrough('Pet & { owner: { address: { city: string; }; }; }')).toBe(false);
      expect(cityThrough('Pet & { owner: { address: { zip: string; }; }; }')).toBe(true);
      expect(cityThrough('Pet & { owner: { email: string; }; }')).toBe(true);
      // What the other gives the member is neither a declared type nor an object type: not followed.
      for (const text of ['Owner | null', 'Owner[]', 'Promise<Owner>', 'Unknown', '{ [key: string]: string; }']) {
        expect(seen(...others, method('Pets.get', `Pet & { owner: ${text}; }`)).has('Owner'), text).toBe(false);
      }
    });

    it("does not read what a member's own value holds where another gives the member something else", () => {
      const email = field('Owner', 'email', 'string');
      const boxed = [type('Boxed'), field('Boxed', 'box', '{ value: Owner; }')];
      const listed = [type('Listed'), field('Listed', 'owners', 'Owner[]')];
      const makes = [type('Makes'), field('Makes', 'make', '() => Owner')];
      const strong = [
        type('StrongBox'),
        field('StrongBox', 'value', '{ email: string; }'),
        type('Strict'),
        field('Strict', 'box', 'StrongBox'),
        field('Strict', 'owners', 'Shelters'),
        field('Strict', 'make', 'MakeShelter'),
        type('Shelters', { extends: undefined, hasUnlistedMembers: undefined, aliasOf: 'Shelter[]' }),
        type('MakeShelter', { extends: undefined, hasUnlistedMembers: undefined, aliasOf: '() => Shelter' }),
      ];
      const emailThrough = (returns: string) =>
        seen(...others, ...boxed, ...listed, ...makes, ...strong, method('Pets.get', returns)).requiredMember(email) !==
        undefined;
      // Alone, amid a type that says nothing of the member, and amid one that gives it the same text.
      for (const holder of ['Boxed', 'Listed', 'Makes']) {
        expect(emailThrough(holder), holder).toBe(true);
        expect(emailThrough(`${holder} & Tagged`), holder).toBe(true);
      }
      expect(emailThrough('Boxed & { box: { value: Owner; }; }')).toBe(true);
      // `box` is a `{ value: Owner }` and a `StrongBox`, whose `value` requires an `email`: what
      // the others give the member says more of what its own value holds, and that is not read.
      expect(emailThrough('Boxed & Strict')).toBe(false);
      expect(emailThrough('Listed & Strict')).toBe(false);
      expect(emailThrough('Makes & Strict')).toBe(false);
      expect(emailThrough('Boxed & { box: { tag: string; }; }')).toBe(false);
      // The same beside a type it is not told from.
      const draft = [type('BoxedDraft'), field('BoxedDraft', 'box', 'StrongBox')];
      expect(
        seen(...others, ...boxed, ...strong, ...draft, method('Pets.get', 'Boxed | BoxedDraft')).requiredMember(email),
      ).toBeUndefined();
    });

    it('reads what an alias holds amid a type that says nothing more of it', () => {
      const email = field('Owner', 'email', 'string');
      const alias = (aliasOf: string) => type('Alias', { extends: undefined, hasUnlistedMembers: undefined, aliasOf });
      const emailThrough = (returns: string, aliasOf: string) =>
        seen(...others, alias(aliasOf), method('Pets.get', returns)).requiredMember(email) !== undefined;
      // An object type written in place: its `value` stands amid the other's member of that name.
      expect(emailThrough('Alias & Tagged', '{ value: Owner; } | null')).toBe(true);
      expect(emailThrough('Alias & { value: { email: string; }; }', '{ value: Owner; } | null')).toBe(false);
      expect(emailThrough('Alias & { other: { email: string; }; }', '{ value: Owner; } | null')).toBe(true);
      // An index signature holds its type under every key, the other's among them.
      expect(emailThrough('Alias & Tagged', '{ [key: string]: Owner; } | null')).toBe(false);
      // An array's elements are the other's under a numbered key alone.
      expect(emailThrough('Alias & Tagged', 'Owner[]')).toBe(true);
      expect(emailThrough('Alias & { length: 1; }', 'Owner[]')).toBe(true);
      expect(emailThrough('Alias & { 0: { email: string; }; }', 'Owner[]')).toBe(false);
    });

    it('lets a type hold a member amid another only as long as it requires the member', () => {
      const baseline = snapshot(client, ...pet, ...owner, ...others, method('Pets.get', 'Pet & Named'));
      const named = (...fields: CompatSymbol[]) => declaredTypes(snapshot(type('Named'), ...fields));
      const through = (later?: ReturnType<typeof declaredTypes>) =>
        certainOutputTypes(baseline, undefined, later).requiredMember(NAME);
      // `Named.name` holds a `name` there, in the baseline and for as long as it is required.
      expect(through()).toBeUndefined();
      expect(through(named(field('Named', 'name', 'string')))).toBeUndefined();
      // Made optional or taken away in the snapshot the baseline is compared with, it holds none.
      expect(through(named(field('Named', 'name', 'string', { optional: true })))).toBe('Pets.get');
      expect(through(named())).toBe('Pets.get');
      // A later snapshot that does not list the type's members says nothing of them.
      expect(through(declaredTypes(snapshot()))).toBeUndefined();
      expect(through(declaredTypes(snapshot(symbol('service_accessor', 'Named'))))).toBeUndefined();
      expect(through(named(field('Named', 'name', 'string', { optional: undefined })))).toBeUndefined();
      // One level down: `Shelter.email` holds an `email` under `owner` as long as it is required.
      const email = field('Owner', 'email', 'string');
      const nested = snapshot(client, ...pet, ...owner, ...others, method('Pets.get', 'Pet & Sheltered'));
      const shelter = (optional: boolean) =>
        declaredTypes(snapshot(type('Shelter'), field('Shelter', 'email', 'string', { optional })));
      expect(certainOutputTypes(nested, undefined, shelter(false)).requiredMember(email)).toBeUndefined();
      expect(certainOutputTypes(nested, undefined, shelter(true)).requiredMember(email)).toBe('Pets.get');
      // An object type written in place is the baseline's own text, and holds what it says.
      const written = snapshot(client, ...pet, ...owner, method('Pets.get', 'Pet & { name: string; }'));
      expect(certainOutputTypes(written, undefined, declaredTypes(snapshot())).requiredMember(NAME)).toBeUndefined();
    });

    it('takes a type amid itself, whole or in part, for the type', () => {
      expect(through('Pet & Pet')).toEqual(ALL);
      expect(through('Pet & Pick<Pet, "name">')).toEqual(ALL);
      expect(through('Pet & Readonly<Pet>')).toEqual(ALL);
      // A generic amid an object type that gives its member the argument: a `Pet` amid a `Pet`.
      const box = [type('Box', { typeParameters: ['T'] }), field('Box', 'value', 'T')];
      expect(through('Box<Pet> & { value: Pet; }', ...box)).toEqual(ALL);
    });

    it('counts on nothing amid a type that does not say which members it has', () => {
      expect(through('Pet & Unsaid')).toEqual(['yes', 'no', 'no', 'no']);
      expect(through('Pet & PetClass')).toEqual(['yes', 'no', 'no', 'no']);
      // A type the SDK does not declare, and the intersection is not read at all.
      expect(through('Pet & Elsewhere')).toEqual(['no', 'no', 'no', 'no']);
    });

    it('says what an alias or a subtype stands amid of the names that are its value, and of none that value holds', () => {
      const alias = (aliasOf: string) => type('Alias', { extends: undefined, hasUnlistedMembers: undefined, aliasOf });
      // The alias's value is a `Pet`: the `name` the intersection requires is the `Pet`'s.
      for (const aliasOf of ['Pet', 'Pet | null', 'Readonly<Pet>', '(Pet)']) {
        expect(through('Alias & { name: string; }', alias(aliasOf)), aliasOf).toEqual(['yes', 'no', 'yes', 'yes']);
        expect(through('Alias & { owner: { email: string; }; }', alias(aliasOf)), aliasOf).toEqual([
          'yes',
          'yes',
          'no',
          'yes',
        ]);
      }
      // Its value holds `Pet`s: the `name` is the array's, the promise's, the function's, and no `Pet`'s.
      for (const aliasOf of [
        'Pet[]',
        'readonly Pet[]',
        '[Pet, Pet]',
        'Promise<Pet>',
        '() => Pet',
        'Record<string, Pet>',
        'Pet[] | null',
      ]) {
        expect(through('Alias & { name: string; }', alias(aliasOf)), aliasOf).toEqual(ALL);
        expect(through('Alias & { owner: { email: string; }; }', alias(aliasOf)), aliasOf).toEqual(ALL);
        expect(through('Alias & Named & Sheltered', alias(aliasOf)), aliasOf).toEqual(ALL);
      }
      // One or many: the one is the alias's value, and what the many hold is not read beside it.
      expect(through('Alias & { name: string; }', alias('Pet | Pet[]'))).toEqual(['yes', 'no', 'yes', 'yes']);
      // What a subtype extends, and a generic's parameter that stands for the argument.
      const kitten = type('Kitten', { extends: ['Pet'] });
      expect(through('Kitten & { name: string; }', kitten)).toEqual(['yes', 'no', 'yes', 'yes']);
      const list = type('PetList', { extends: ['Array<Pet>'] });
      expect(through('PetList & { name: string; }', list)).toEqual(ALL);
      const elements = type('Elements', {
        extends: undefined,
        hasUnlistedMembers: undefined,
        typeParameters: ['T'],
        aliasOf: 'T[]',
      });
      expect(through('Elements<Pet> & { name: string; }', elements)).toEqual(ALL);
      const same = type('Same', {
        extends: undefined,
        hasUnlistedMembers: undefined,
        typeParameters: ['T'],
        aliasOf: 'T',
      });
      expect(through('Same<Pet> & { name: string; }', same)).toEqual(['yes', 'no', 'yes', 'yes']);
      expect(through('Same<Pet[]> & { name: string; }', same)).toEqual(ALL);
    });

    it('reads the members no field lists amid types that say which members they have', () => {
      const byId = type('PetsById', { hasUnlistedMembers: true, unlistedMembers: ['[id: string]: Pet'] });
      const fetcher = type('PetFetcher', { hasUnlistedMembers: true, unlistedMembers: ['(id: string): Pet'] });
      // The index signature holds a `Pet` under every key the others do not name.
      expect(through('PetsById & Tagged', byId)).toEqual(ALL);
      expect(through('PetsById & { rex: Pet & { name: string; }; }', byId)).toEqual(ALL);
      expect(through('PetFetcher & { name: string; }', fetcher)).toEqual(ALL);
      // Not amid one that does not say, nor beside a type it is not told from.
      expect(through('PetsById & Unsaid', byId)).toEqual(['no', 'no', 'no', 'no']);
      expect(through('PetsById | Tagged', byId)).toEqual(['no', 'no', 'no', 'no']);
      expect(through('PetsById | null', byId)).toEqual(ALL);
    });

    it('counts on a member through another way that hands the type alone', () => {
      const two = seen(...others, method('Pets.find', 'Pet & Named'), method('Pets.get', 'Pet'));
      expect([two.member(NAME), two.requiredMember(NAME)]).toEqual(['Pets.find', 'Pets.get']);
    });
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

  describe('a name a text uses that the SDK declares for itself (`localNames`)', () => {
    // The module that declares `Holder` has an `Owner` of its own, which the entry point does not export.
    const LOCAL = { localNames: { Owner: 'interface Owner { id: string; }' } };
    const param = (text: string, localNames?: unknown) => ({
      ...parameters(text)[0],
      ...(localNames === undefined ? {} : { localNames }),
    });
    const takes = (fqName: string, text: string, localNames?: unknown, returns?: string) =>
      symbol('callable', fqName, {
        ownerFqName: fqName.slice(0, fqName.lastIndexOf('.')),
        parameters: [param(text, localNames)] as never,
        ...(returns === undefined ? {} : { returns: { name: returns } }),
      });
    /** Whether the snapshot's `Owner` is handed to callers. */
    const handed = (...symbols: CompatSymbol[]) => seen(...symbols).has('Owner');

    it('is not the type the snapshot declares under that name: in a member, a supertype, an alias, a member no field lists', () => {
      for (const extra of [{}, LOCAL]) {
        const declared = extra !== LOCAL;
        expect(handed(type('Holder'), field('Holder', 'owner', 'Owner', extra), method('Pets.get', 'Holder'))).toBe(
          declared,
        );
        expect(handed(type('Sub', { extends: ['Owner'], ...extra }), method('Pets.get', 'Sub'))).toBe(declared);
        const chosen = type('Chosen', {
          extends: undefined,
          hasUnlistedMembers: undefined,
          aliasOf: 'Owner | null',
          ...extra,
        });
        expect(handed(chosen, method('Pets.get', 'Chosen[]'))).toBe(declared);
        const byId = type('ById', { hasUnlistedMembers: true, unlistedMembers: ['[id: string]: Owner'], ...extra });
        expect(handed(byId, method('Pets.get', 'ById'))).toBe(declared);
      }
    });

    it('is not that type in a parameter, in what the callable returns, or in a property of its class', () => {
      expect(handed(takes('Pets.on', '(event: Owner) => void'))).toBe(true);
      expect(handed(takes('Pets.on', '(event: Owner) => void', { Owner: '<Owner>' }))).toBe(false);
      // A return carries no list. The callable's parameters list its type parameters, and its class's.
      expect(handed(takes('Pets.get', 'Owner', undefined, 'Owner'))).toBe(true);
      expect(handed(takes('Pets.get', 'Owner', { Owner: '<Owner>' }, 'Owner'))).toBe(false);
      const put = takes('Pets.put', 'Owner', { Owner: 'class <Owner>' });
      expect(handed(put, method('Pets.find', 'Owner'))).toBe(false);
      expect(handed(put, property('Pets', 'last', 'Owner'))).toBe(false);
      // So does what a parameter lists of the module: a declaration, or a name with no text.
      for (const text of ['interface Owner {\n    id: string;\n}', null]) {
        const module = takes('Pets.put', 'Owner', { Owner: text });
        expect(handed(module, method('Pets.find', 'Owner')), String(text)).toBe(false);
        expect(handed(module, property('Pets', 'last', 'Owner')), String(text)).toBe(false);
      }
      // A type parameter another method declares for itself is in scope there and nowhere else.
      const echo = takes('Pets.echo', 'Owner', { Owner: '<Owner extends string>' }, 'Owner');
      expect(handed(echo)).toBe(false);
      expect(handed(echo, method('Pets.find', 'Owner'))).toBe(true);
      expect(handed(echo, property('Pets', 'last', 'Owner'))).toBe(true);
      expect(handed(echo, takes('Pets.on', '(event: Owner) => void'))).toBe(true);
      // Another class's parameters say nothing of this one's.
      expect(handed(put, symbol('service_accessor', 'Owners'), method('Owners.get', 'Owner'))).toBe(true);
      expect(handed(put, symbol('service_accessor', 'Owners'), property('Owners', 'last', 'Owner'))).toBe(true);
    });

    it('leaves a declared type that stands with such a name with a type that does not say which members it has', () => {
      const others = [
        type('Tagged'),
        field('Tagged', 'tag', 'string'),
        type('Page', { typeParameters: ['T'] }),
        field('Page', 'data', 'T[]'),
      ];
      /** Through a member typed `text`: `Pet.name` at all, and as one that is there. */
      const through = (text: string, localNames?: unknown) => {
        const got = seen(
          ...others,
          type('Holder'),
          field('Holder', 'pet', text, localNames === undefined ? {} : { localNames: localNames as never }),
          method('Pets.get', 'Holder'),
        );
        return [got.member(NAME) !== undefined, got.requiredMember(NAME) !== undefined];
      };
      // Beside the snapshot's `Tagged` a `Pet` is told apart. The SDK's own `Tagged` may be anything.
      expect(through('Pet | Tagged')).toEqual([true, true]);
      expect(through('Pet | Tagged', { Tagged: 'interface Tagged { name?: string; }' })).toEqual([true, false]);
      // Amid one, the intersection is not read.
      expect(through('Pet & Tagged')).toEqual([true, true]);
      expect(through('Pet & Tagged', { Tagged: null })).toEqual([false, false]);
      // A generic written with one among its arguments is reached without them.
      expect(through('Page<Pet>')).toEqual([true, true]);
      expect(through('Page<Pet>', { Pet: null })).toEqual([false, false]);
      expect(through('Page<Tagged | Pet>', { Tagged: null })).toEqual([false, false]);
      // The name itself is left out wherever it stands, and the others are read.
      expect(through('{ pet: Pet; tagged: Tagged; }', { Tagged: null })).toEqual([true, true]);
      expect(through('Pet[]', { Pet: null })).toEqual([false, false]);
    });

    it('takes every name for one where the value is no list of names', () => {
      const holder = (localNames: unknown) => [
        type('Holder'),
        field('Holder', 'owner', 'Owner', { localNames: localNames as never }),
        method('Pets.get', 'Holder'),
      ];
      for (const odd of [null, true, 'Owner', 5, ['Owner']]) {
        expect(handed(...holder(odd)), JSON.stringify(odd)).toBe(false);
        expect(handed(takes('Pets.on', '(event: Owner) => void', odd)), JSON.stringify(odd)).toBe(false);
        expect(handed(takes('Pets.put', 'string', odd), method('Pets.find', 'Owner')), JSON.stringify(odd)).toBe(false);
      }
      // A list that names none, or names another.
      expect(handed(...holder({}))).toBe(true);
      expect(handed(...holder({ Pet: null }))).toBe(true);
    });

    it('is read by this walk alone: outputTypes takes a type for read unless it is shown to be built only', () => {
      const symbols = [client, ...pet, ...owner, type('Holder'), field('Holder', 'owner', 'Owner', LOCAL)];
      const returned = snapshot(...symbols, method('Pets.get', 'Holder'));
      expect(outputTypes(returned).has('Owner')).toBe(true);
      expect(certainOutputTypes(returned).has('Owner')).toBe(false);
    });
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
