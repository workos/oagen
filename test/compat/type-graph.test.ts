import { describe, it, expect } from 'vitest';
import type { CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import {
  declaredTypes,
  declaresSupertype,
  inputTypes,
  isObjectAlias,
  isRecordedByNameOnly,
  ownRecord,
  recordedEnumMembers,
  recordedMembers,
  typeParametersOf,
} from '../../src/compat/type-graph.js';
import {
  bareTypeName,
  genericWrapperOf,
  handsBackItsArgument,
  keepsMember,
  namesWithArguments,
  supertypeName,
  typeNamesIn,
  typesTakenIn,
  WHOLE_TYPE,
  withoutRepeatedIntersectionMembers,
} from '../../src/compat/type-names.js';
import type { TakenType, TypePart } from '../../src/compat/type-names.js';

/**
 * #750: what a snapshot says about its declared types, and the three readers
 * the differ asks: which types a text mentions, whether a type declares that
 * it extends another, and which types callers build.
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
const callable = (fqName: string, ...parameterTypes: string[]) =>
  symbol('callable', fqName, {
    ownerFqName: fqName.slice(0, fqName.lastIndexOf('.')),
    parameters: parameterTypes.map((name, position) => ({
      publicName: `p${position}`,
      position,
      required: true,
      nullable: false,
      hasDefault: false,
      passing: 'positional' as const,
      type: { name },
      sensitivity: { order: true, publicName: false, requiredness: true, type: true },
    })),
  });
const snapshot = (...symbols: CompatSymbol[]): CompatSnapshot => ({
  schemaVersion: '1',
  source: { extractedAt: '2026-01-01T00:00:00.000Z' },
  policies: getDefaultPolicy('node'),
  symbols,
});

describe('#750 typeNamesIn', () => {
  const names = (text: string) => typeNamesIn(text).sort();

  it.each([
    ['Foo', ['Foo']],
    ['Foo[]', ['Foo']],
    ['Foo[][]', ['Foo']],
    ['readonly Foo[]', ['Foo', 'readonly']],
    ['Foo | undefined', ['Foo', 'undefined']],
    ['Foo | Bar', ['Bar', 'Foo']],
    ['Foo & Bar', ['Bar', 'Foo']],
    ['Promise<Foo>', ['Foo', 'Promise']],
    ['Promise<Foo[]>', ['Foo', 'Promise']],
    ['Record<string, Foo>', ['Foo', 'Record', 'string']],
    ['Map<string, Foo[]>', ['Foo', 'Map', 'string']],
    ['[Foo, Bar]', ['Bar', 'Foo']],
    ['{ body: Foo; }', ['Foo', 'body']],
    ['(owner: Foo) => Bar', ['Bar', 'Foo', 'owner']],
    ['?Foo', ['Foo']],
    ['*Foo', ['Foo']],
    ['[]*Foo', ['Foo']],
    ['map[string]Foo', ['Foo', 'map', 'string']],
    ['Optional[Foo]', ['Foo', 'Optional']],
    ['list[Foo] | None', ['Foo', 'None', 'list']],
    ['Dict[str, List[Foo]]', ['Dict', 'Foo', 'List', 'str']],
    ['Option<Vec<Foo>>', ['Foo', 'Option', 'Vec']],
    ['List<Foo?>?', ['Foo', 'List']],
    ['[String: Foo]', ['Foo', 'String']],
    ['T.nilable(Foo)', ['Foo', 'T', 'T.nilable', 'nilable']],
  ])('%s', (text, expected) => {
    expect(names(text)).toEqual(expected);
  });

  it('gives a name path as written and each of its segments', () => {
    expect(names('models.Foo')).toEqual(['Foo', 'models', 'models.Foo']);
    expect(names('crate::models::Foo')).toEqual(['Foo', 'crate', 'crate::models::Foo', 'models']);
    expect(names('\\Acme\\Models\\Foo')).toEqual(['Acme', 'Foo', 'Models', '\\Acme\\Models\\Foo']);
    expect(names('Petstore.Pets.Foo.t()')).toEqual(['Foo', 'Pets', 'Petstore', 'Petstore.Pets.Foo.t', 't']);
  });

  it('skips a string literal whole', () => {
    expect(names("Exclude<Foo, 'id' | 'name'>")).toEqual(['Exclude', 'Foo']);
    expect(names('Extract<Foo, "id">')).toEqual(['Extract', 'Foo']);
    // The keys of an `Omit` are read: it takes a part of `Foo`, not `Foo` whole.
    expect(names("Omit<Foo, 'id' | 'name'>")).toEqual([]);
    expect(names('Omit<Foo, "id">')).toEqual([]);
    expect(names("'Foo' | 'Bar'")).toEqual([]);
    expect(names('Literal["Foo", "Bar"]')).toEqual(['Literal']);
    // A quoted forward reference is not followed, as `bareTypeName` does not look one up.
    expect(names('Optional["Foo"]')).toEqual(['Optional']);
    expect(bareTypeName('"Foo"')).toBe('"Foo"');
  });

  it('reads through an apostrophe that opens no string literal', () => {
    // Rust lifetimes: one apostrophe, or two with type syntax between them.
    expect(names("&'a Foo")).toEqual(['Foo', 'a']);
    expect(names("&'a Foo, &'b Bar")).toEqual(['Bar', 'Foo', 'a', 'b']);
    expect(names("Cow<'a, Foo>")).toEqual(['Cow', 'Foo', 'a']);
    expect(names("Box<dyn Handler<'a> + 'a>")).toEqual(['Box', 'Handler', 'a', 'dyn']);
    // A template literal type's placeholders are types (and `$` is a name a type may have).
    expect(names('`${Prefix}-${Foo}`')).toEqual(['$', 'Foo', 'Prefix']);
    expect(names('`pet-${string}`')).toEqual(['$', 'pet', 'string']);
    expect(names('`pets`')).toEqual([]);
  });

  it('gives the names taken whole: not a type a Partial, a Pick or an Omit takes a part of', () => {
    expect(names('Partial<Foo>')).toEqual([]);
    expect(names("Pick<Foo, 'id'>")).toEqual([]);
    expect(names("Omit<Foo, 'id'>")).toEqual([]);
    expect(names('Partial<Foo> | Bar')).toEqual(['Bar']);
    expect(names('Partial <Foo>')).toEqual([]);
    expect(names('Promise<Partial<Foo>>')).toEqual(['Promise']);
    // What a `Partial` holds that is no declared type's name is read as any
    // other text: a value of it is built from whole `Foo`s.
    expect(names('Partial<Record<string, Foo>> & Bar')).toEqual(['Bar', 'Foo', 'Record', 'string']);
    expect(names('Partial<(a: Foo) => Bar> | Baz')).toEqual(['Bar', 'Baz', 'Foo', 'a']);
    // The other utility types keep every member of their argument.
    expect(names('Required<Foo>')).toEqual(['Foo', 'Required']);
    expect(names('Readonly<Foo>')).toEqual(['Foo', 'Readonly']);
    // A type that is merely named so, and an argument list that never closes.
    expect(names('Partial')).toEqual(['Partial']);
    expect(names('PartialFoo<Bar>')).toEqual(['Bar', 'PartialFoo']);
    expect(names('Partial<Foo')).toEqual(['Foo', 'Partial']);
  });

  it('names what bareTypeName names, for every text that names one type', () => {
    const texts = [
      'Foo',
      'Foo[]',
      'Foo | null',
      'Foo | undefined',
      'undefined | Foo',
      'Foo | None',
      '?Foo',
      'Foo?',
      '*Foo',
      'Optional[Foo]',
      'Promise<Foo>',
      'Promise<Foo | null>',
      'List<Foo>?',
      '(Foo | null)[]',
      '\\Acme\\Foo',
      '?\\Acme\\Foo',
      'Option<Vec<Foo>>',
      'Union[Foo, None]',
      'T.nilable(Foo)',
      'Iterator[*Foo]',
    ];
    for (const text of texts) {
      expect(bareTypeName(text), text).toBe('Foo');
      expect(typeNamesIn(text), text).toContain('Foo');
    }
  });

  it('returns nothing for a text with no name, and never throws', () => {
    for (const text of [
      '',
      ' ',
      '[]',
      '{}',
      '()',
      '|',
      "'",
      '"',
      '`',
      "''",
      '\\',
      '.',
      '::',
      '<',
      'Partial<',
      '<<<>',
    ]) {
      expect(() => typeNamesIn(text), text).not.toThrow();
    }
    expect(typeNamesIn('')).toEqual([]);
    expect(typeNamesIn('123')).toEqual([]);
  });
});

/** A taken type as one word: `Foo` whole, `Foo without(a,b)`, `Foo only(a)`,
 *  `Foo optional`, `Foo optional without(a)`. */
const partOf = ({ name, part }: TakenType): string => {
  if (part === WHOLE_TYPE) return name;
  const keys = [...part.keys].sort().join(',');
  const members = part.only ? ` only(${keys})` : part.keys.size > 0 ? ` without(${keys})` : '';
  return `${name}${part.optional ? ' optional' : ''}${members}`;
};
const taken = (text: string, part?: TypePart) => typesTakenIn(text, { part }).map(partOf);
const without = (...keys: string[]): TypePart => ({ keys: new Set(keys), only: false, optional: false });

describe('#750 typesTakenIn (#759 review: the part of a type an Omit, a Pick or a Partial takes)', () => {
  it.each<[string, string[]]>([
    // the three wrappers
    ['Omit<Foo, "a">', ['Foo without(a)']],
    ['Pick<Foo, "a">', ['Foo only(a)']],
    ['Partial<Foo>', ['Foo optional']],
    // the keys: a union, in any quotes and spacing
    ["Omit<Foo, 'a' | 'b'>", ['Foo without(a,b)']],
    ['Omit<Foo, "a" | "a">', ['Foo without(a)']],
    ['Omit<Foo, `a`>', ['Foo without(a)']],
    ['Omit < Foo , "a" >', ['Foo without(a)']],
    ["Omit<\n  Foo,\n  | 'a'\n  | 'b'\n>", ['Foo without(a,b)']],
    ['Omit<Foo, "owner-id" | "a b">', ['Foo without(a b,owner-id)']],
    ['Partial <Foo>', ['Foo optional']],
    // one inside another: the members both keep, none required under a Partial
    ['Partial<Omit<Foo, "a">>', ['Foo optional without(a)']],
    ['Omit<Partial<Foo>, "a">', ['Foo optional without(a)']],
    ['Omit<Omit<Foo, "a">, "b">', ['Foo without(a,b)']],
    ['Pick<Omit<Foo, "a">, "a" | "b">', ['Foo only(b)']],
    ['Omit<Pick<Foo, "a" | "b">, "a">', ['Foo only(b)']],
    ['Pick<Pick<Foo, "a" | "b">, "b" | "c">', ['Foo only(b)']],
    ['Partial<Pick<Foo, "a">>', ['Foo optional only(a)']],
    ['Pick<Partial<Foo>, "a">', ['Foo optional only(a)']],
    ['Partial<Partial<Foo>>', ['Foo optional']],
    // each type the first argument names at the top
    ['Omit<Foo & Bar, "a">', ['Foo without(a)', 'Bar without(a)']],
    ['Omit<Foo | Bar, "a">', ['Foo without(a)', 'Bar without(a)']],
    ['Omit<(Foo | Bar) & Baz, "a">', ['Foo without(a)', 'Bar without(a)', 'Baz without(a)']],
    ['Omit<| Foo | Bar, "a">', ['Foo without(a)', 'Bar without(a)']],
    ['Omit<(Foo), "a">', ['Foo without(a)']],
    ['Omit<models.Foo, "a">', ['models.Foo without(a)', 'models without(a)', 'Foo without(a)']],
    // wherever the wrapper stands
    ['Promise<Omit<Foo, "a">>', ['Promise', 'Foo without(a)']],
    ['Readonly<Omit<Foo, "a">>', ['Readonly', 'Foo without(a)']],
    ['Omit<Foo, "a">[]', ['Foo without(a)']],
    ['{ owner: Omit<Foo, "a"> }', ['owner', 'Foo without(a)']],
    ['(owner: Omit<Foo, "a">) => void', ['owner', 'Foo without(a)', 'void']],
    ['Omit<Foo, "a"> & { a?: Bar }', ['Foo without(a)', 'a', 'Bar']],
    // a type taken twice is given twice, each time with its part
    ['Omit<Foo, "a"> | Foo', ['Foo without(a)', 'Foo']],
    ['Foo | Omit<Foo, "a">', ['Foo', 'Foo without(a)']],
    ['Omit<Foo, "a"> | Omit<Foo, "b">', ['Foo without(a)', 'Foo without(b)']],
    ['Partial<Foo> | Foo', ['Foo optional', 'Foo']],
    ['Partial<Foo> & Pick<Foo, "a">', ['Foo optional', 'Foo only(a)']],
  ])('%j → %j', (text, expected) => {
    expect(taken(text)).toEqual(expected);
  });

  it('reads whole what a first argument holds that is no declared type by name, but under a Pick', () => {
    // Nothing names the type whose members the keys choose among.
    expect(taken('Omit<Page<Foo>, "a">')).toEqual(['Page', 'Foo']);
    expect(taken('Omit<{ foo: Foo }, "a">')).toEqual(['foo', 'Foo']);
    expect(taken('Omit<Foo[], "a">')).toEqual(['Foo']);
    expect(taken('Omit<Foo & Page<Bar>, "a">')).toEqual(['Foo without(a)', 'Page', 'Bar']);
    expect(taken('Partial<Record<string, Foo>>')).toEqual(['Record', 'string', 'Foo']);
    expect(taken('Partial<{ foo: Foo }>')).toEqual(['foo', 'Foo']);
    // A `Pick` keeps only what its keys list, and which of these that is the text does not say.
    expect(taken('Pick<{ foo: Foo }, "foo">')).toEqual([]);
    expect(taken('Pick<Page<Foo>, "a">')).toEqual([]);
    expect(taken('Pick<Foo & { bar: Bar }, "a">')).toEqual(['Foo only(a)']);
    // An argument with a function type in it is not taken apart at all.
    expect(taken('Partial<(a: Foo) => Bar | Baz>')).toEqual(['a', 'Foo', 'Bar', 'Baz']);
    expect(taken('Omit<Foo & { done: () => void }, "a">')).toEqual(['Foo', 'done', 'void']);
    expect(taken('Pick<Foo & { done: () => void }, "a">')).toEqual([]);
  });

  it('makes up no part where the text spells no keys: an Omit is read whole, a Pick not at all', () => {
    for (const keys of [
      'Keys',
      'keyof Bar',
      '"a" | Keys',
      'never',
      '1',
      '("a" | "b")',
      '`a${string}`',
      '"a\\"b"',
      '',
    ]) {
      const omitted = typesTakenIn(`Omit<Foo, ${keys}>`);
      expect(
        omitted.map(({ name }) => name),
        keys,
      ).toEqual(expect.arrayContaining(['Omit', 'Foo']));
      expect(
        omitted.every(({ part }) => part === WHOLE_TYPE),
        keys,
      ).toBe(true);
      expect(taken(`Pick<Foo, ${keys}>`), keys).toEqual([]);
    }
    // The wrong number of arguments says no part either.
    expect(taken('Omit<Foo>')).toEqual(['Omit', 'Foo']);
    expect(taken('Omit<Foo, "a", "b">')).toEqual(['Omit', 'Foo']);
    expect(taken('Pick<Foo>')).toEqual([]);
    expect(taken('Partial<Foo, Bar>')).toEqual([]);
    expect(taken('Partial<>')).toEqual([]);
    // One that spells none, under one that does.
    expect(taken('Partial<Omit<Foo, Keys>>')).toEqual(['Omit', 'Foo', 'Keys']);
    expect(taken('Omit<Omit<Foo, Keys>, "a">')).toEqual(['Omit', 'Foo', 'Keys']);
    expect(taken('Omit<Pick<Foo, Keys>, "a">')).toEqual([]);
    expect(taken('Pick<Omit<Foo, Keys>, "a">')).toEqual([]);
  });

  it('reads only the three wrappers, by name and with their angle brackets', () => {
    expect(taken('Omitted<Foo, "a">')).toEqual(['Omitted', 'Foo']);
    expect(taken('ns.Omit<Foo, "a">')).toEqual(['ns.Omit', 'ns', 'Omit', 'Foo']);
    expect(taken('Omit')).toEqual(['Omit']);
    expect(taken('Omit<Foo, "a"')).toEqual(['Omit', 'Foo']);
    expect(taken('Omit[Foo, "a"]')).toEqual(['Omit', 'Foo']);
    expect(taken('Required<Foo>')).toEqual(['Required', 'Foo']);
    expect(taken('Exclude<Foo, "a">')).toEqual(['Exclude', 'Foo']);
  });

  it('takes a text in the part its own type is taken in', () => {
    // A supertype's entry, or what an alias stands for, of a type taken without `a`.
    expect(taken('Base', without('a'))).toEqual(['Base without(a)']);
    expect(taken('A | B', without('a'))).toEqual(['A without(a)', 'B without(a)']);
    expect(taken('A & (B | C)', without('a'))).toEqual(['A without(a)', 'B without(a)', 'C without(a)']);
    expect(taken('Omit<Base, "b">', without('a'))).toEqual(['Base without(a,b)']);
    expect(taken('Pick<Base, "a" | "c">', without('a'))).toEqual(['Base only(c)']);
    expect(taken('Partial<Base>', without('a'))).toEqual(['Base optional without(a)']);
    // The part is of the type's own members, not of what those are built from.
    expect(taken('Base[]', without('a'))).toEqual(['Base']);
    expect(taken('Promise<Base>', without('a'))).toEqual(['Promise', 'Base']);
    expect(taken('{ base: Base }', without('a'))).toEqual(['base', 'Base']);
    expect(taken('Omit<Base, Keys>', without('a'))).toEqual(['Omit', 'Base', 'Keys']);
    expect(taken('Pick<Base, Keys>', without('a'))).toEqual([]);
    expect(taken('', without('a'))).toEqual([]);
  });

  it("reads one of the three names as the SDK's own type where the SDK declares it", () => {
    const declaring =
      (...declared: string[]) =>
      (text: string, part?: TypePart) =>
        typesTakenIn(text, { part, declares: (name) => declared.includes(name) }).map(partOf);
    // `export type Partial<T> = { value: T }`: a `T` in a box, read as any generic is.
    expect(declaring('Partial')('Partial<Foo>')).toEqual(['Partial', 'Foo']);
    expect(declaring('Pick')('Pick<Foo, "a">')).toEqual(['Pick', 'Foo']);
    expect(declaring('Omit')('Omit<Foo, "a">')).toEqual(['Omit', 'Foo']);
    expect(declaring('Partial')('Promise<Partial<Foo>[]> | Bar')).toEqual(['Promise', 'Partial', 'Foo', 'Bar']);
    // Only the name the SDK declares: the other two stay TypeScript's.
    expect(declaring('Partial')('Omit<Foo, "a"> | Partial<Bar>')).toEqual(['Foo without(a)', 'Partial', 'Bar']);
    expect(declaring('Omit')('Partial<Foo> | Pick<Bar, "a">')).toEqual(['Foo optional', 'Bar only(a)']);
    // Under a wrapper that is TypeScript's, the SDK's type is no declared type by name: read whole.
    expect(declaring('Partial')('Omit<Partial<Foo>, "a">')).toEqual(['Partial', 'Foo']);
    expect(declaring('Omit')('Partial<Omit<Foo, "a">>')).toEqual(['Omit', 'Foo']);
    expect(declaring('Partial')('Pick<Partial<Foo>, "a">')).toEqual([]);
    // ... and in a text that is itself taken in part.
    expect(declaring('Partial')('Partial<Base>', without('a'))).toEqual(['Partial', 'Base']);
    expect(declaring('Omit')('Base & Omit<Other, "b">', without('a'))).toEqual(['Base without(a)', 'Omit', 'Other']);
    // A name that is merely like one of the three is asked nothing.
    expect(declaring('PartialFoo', 'ns')('Partial<Foo> | ns.Omit<Bar, "a">')).toEqual([
      'Foo optional',
      'ns.Omit',
      'ns',
      'Omit',
      'Bar',
    ]);
    // Told nothing of the SDK, the three are TypeScript's.
    expect(taken('Partial<Foo>')).toEqual(['Foo optional']);
    expect(typeNamesIn('Partial<Foo>')).toEqual([]);
  });

  it('does not read again, whole, the object type a text writes in place for a type that records its members', () => {
    const recorded = (text: string, part: TypePart = without('address')) =>
      typesTakenIn(text, { part, membersRecorded: true }).map(partOf);
    // `type Options = { name: string; address: Address }`, taken as `Omit<Options, 'address'>`:
    // the alias's members say what the part keeps, and the text holds them all.
    expect(recorded('{ name: string; address: Address; }')).toEqual([]);
    expect(taken('{ name: string; address: Address; }', without('address'))).toEqual([
      'name',
      'string',
      'address',
      'Address',
    ]);
    // The types the text names at its top are taken in the part, as ever.
    expect(recorded('Named & { address: Address; }')).toEqual(['Named without(address)']);
    expect(recorded('Omit<Owner, "ownerId"> & { note?: Note | undefined; }')).toEqual([
      'Owner without(address,ownerId)',
    ]);
    expect(recorded('(Named | Other) & { address: Address; }')).toEqual([
      'Named without(address)',
      'Other without(address)',
    ]);
    // An object type under a wrapper in that text holds the type's members too.
    expect(recorded('Omit<{ a: Foo; x: Bar; }, "x"> & Named')).toEqual(['Named without(address)']);
    expect(recorded('Partial<{ a: Foo; }>')).toEqual([]);
    // What a `Pick` holds that is no declared type by name is not read, here as anywhere.
    expect(recorded('Pick<Page<Foo>, "a"> & Named')).toEqual(['Named without(address)']);
    expect(recorded('Omit<Pick<{ a: Foo; }, "a">, "x">')).toEqual([]);
    // A key in brackets is a member the type records under no name: the text is still read.
    expect(recorded('{ [key: string]: string | Address; name: string; }')).toEqual([
      'key',
      'string',
      'Address',
      'name',
    ]);
    expect(recorded('Named & { [key: string]: Address; }')).toEqual([
      'Named without(address)',
      'key',
      'string',
      'Address',
    ]);
    // What a generic does with its argument is recorded nowhere: it is read as before.
    expect(recorded('Page<Address>')).toEqual(['Page', 'Address']);
    expect(recorded('Record<string, Address> & { name: string; }')).toEqual(['Record', 'string', 'Address']);
    expect(recorded('Address[]')).toEqual(['Address']);
    // Taken whole, a text is read whole, whatever its type records.
    expect(typesTakenIn('{ name: string; address: Address; }', { membersRecorded: true }).map(partOf)).toEqual([
      'name',
      'string',
      'address',
      'Address',
    ]);
  });

  it('says which members a part keeps', () => {
    const [{ part: omitted }] = typesTakenIn('Omit<Foo, "a">');
    const [{ part: picked }] = typesTakenIn('Pick<Foo, "a">');
    const [{ part: partial }] = typesTakenIn('Partial<Foo>');
    expect([keepsMember(omitted, 'a'), keepsMember(omitted, 'b')]).toEqual([false, true]);
    expect([keepsMember(picked, 'a'), keepsMember(picked, 'b')]).toEqual([true, false]);
    expect([keepsMember(partial, 'a'), partial.optional, omitted.optional]).toEqual([true, true, false]);
    expect([keepsMember(WHOLE_TYPE, 'a'), WHOLE_TYPE.optional]).toEqual([true, false]);
    // A key is a whole name.
    expect(keepsMember(typesTakenIn('Omit<Foo, "owner">')[0].part, 'ownerId')).toBe(true);
  });

  it('reads a text with none of the wrappers as before: every name, whole', () => {
    for (const text of [
      'Foo',
      'Foo[] | Bar',
      'Record<string, Promise<Foo | null>>',
      '{ body: Foo; done: (error: Failure) => void; }',
      'Optional["Foo"]',
      "Option<&'a Foo>",
      'crate::models::Foo',
      'list[models.Foo] | None',
      'Required<Foo> & Readonly<Bar>',
    ]) {
      const all = typesTakenIn(text);
      expect(
        all.every(({ part }) => part === WHOLE_TYPE),
        text,
      ).toBe(true);
      expect(
        all.map(({ name }) => name),
        text,
      ).toEqual(typeNamesIn(text));
    }
  });
});

describe('#750 namesWithArguments', () => {
  it.each<[string, string[]]>([
    ['Promise<Foo>', ['Promise']],
    ['Option<Foo>', ['Option']],
    ['Optional[Foo]', ['Optional']],
    ['T.nilable(Foo)', ['T.nilable']],
    ['models.Page[Foo] | None', ['models.Page']],
    ['Promise<Sequence<Foo>[]>', ['Promise', 'Sequence']],
    ['Nullable <Foo>', ['Nullable']],
    ['Record<string, Option<Foo>>', ['Record', 'Option']],
    // no arguments: a plain name, an array, an optional spelling without a wrapper
    ['Foo', []],
    ['Foo[]', []],
    ['Foo[][] | null', []],
    ['?Foo', []],
    ['\\Acme\\Foo', []],
    ['Foo.t()', []],
    // not a name with arguments: a tuple, an object type, a function type, a string literal
    ['[Foo, Bar]', []],
    ['{ body: Foo; }', []],
    ['(body: Foo) => Bar', []],
    ["'Option' | Foo", []],
    ['', []],
  ])('%j → %j', (text, expected) => {
    expect(namesWithArguments(text)).toEqual(expected);
  });
});

describe('#750 genericWrapperOf', () => {
  it.each([
    ['Promise<Foo>', 'Promise'],
    ['Promise<Foo | null>', 'Promise'],
    ['Promise<Foo> | undefined', 'Promise'],
    ['Promise<Foo>[]', 'Promise'],
    ['Sink<Foo>', 'Sink'],
    ['models.Page[Foo]', 'models.Page'],
    ['list[Foo] | None', 'list'],
    ['List<Foo?>?', 'List'],
    ['Option<Vec<Foo>>', 'Vec'],
    ['Iterator[*Foo]', 'Iterator'],
  ])('%s is read through %s', (text, wrapper) => {
    expect(genericWrapperOf(text)).toBe(wrapper);
    expect(bareTypeName(text)).toBe('Foo');
  });

  it.each([
    // The name stands alone, or behind an optional spelling or an array.
    'Foo',
    'Foo[]',
    'Foo | null',
    '?Foo',
    '*Foo',
    'Optional[Foo]',
    'Option<Foo>',
    'T.nilable(Foo)',
    '(Foo | null)[]',
    '\\Acme\\Foo',
  ])('%s has no generic around its name', (text) => {
    expect(genericWrapperOf(text)).toBeUndefined();
    expect(bareTypeName(text)).toBe('Foo');
  });

  it.each(['Record<string, Foo>', 'Promise<Foo[]>', 'Foo | Bar', 'Foo[][]', '{ a: Foo }', '() => Foo', '', 'Promise<'])(
    '%s names no single type, so nothing is read through',
    (text) => {
      expect(genericWrapperOf(text)).toBeUndefined();
    },
  );
});

describe('#750 handsBackItsArgument', () => {
  it.each([
    'Promise',
    'PromiseLike',
    'Awaitable',
    'Array',
    'ReadonlyArray',
    'Set',
    'Iterable',
    'AsyncIterable',
    'list',
    'List',
    'Sequence',
    'frozenset',
  ])('%s holds values of its argument', (generic) => {
    expect(handsBackItsArgument(generic)).toBe(true);
  });

  it('reads the last segment of a qualified name', () => {
    expect(handsBackItsArgument('typing.Sequence')).toBe(true);
    expect(handsBackItsArgument('collections.abc.Iterable')).toBe(true);
    expect(handsBackItsArgument(' Promise ')).toBe(true);
  });

  it.each([
    // generics that take their argument, or may
    'Sink',
    'Observer',
    'Subject',
    'WritableStream',
    'Comparator',
    'Action',
    'Consumer',
    'Dispatch',
    // generics of the SDK's own, and names that only resemble one on the list
    'Page',
    'ListResource',
    'PromiseQueue',
    'MyPromise',
    'promise',
    'Sequence.Builder',
    '',
  ])('%s is not known to', (generic) => {
    expect(handsBackItsArgument(generic)).toBe(false);
  });
});

describe('#750 withoutRepeatedIntersectionMembers', () => {
  it.each([
    ['(() => void) & (() => void)', '() => void'],
    ['{ x: number; } & { x: number; }', '{ x: number; }'],
    ['((() => void) & (() => void)) | undefined', '(() => void) | undefined'],
    ['({ x: number; } & { x: number; }) | undefined', '{ x: number; } | undefined'],
    ['({ x: number; } & { x: number; }) | null | undefined', '{ x: number; } | null | undefined'],
    ['A & A & B', 'A & B'],
    ['(A & A & B) | undefined', '(A & B) | undefined'],
    ['(A | B) & (A | B)', 'A | B'],
    ['Promise<A> & Promise<A>', 'Promise<A>'],
    ['{ a: "x & y"; } & { a: "x & y"; }', '{ a: "x & y"; }'],
  ])('%s is %s', (text, expected) => {
    expect(withoutRepeatedIntersectionMembers(text)).toBe(expected);
  });

  it.each([
    'string',
    'string | undefined',
    '() => void',
    '(() => void) | undefined',
    '(() => void)',
    '{ x: number; } & { y: string; }',
    '({ x: number; } & { y: string; }) | undefined',
    'A & B',
    // an intersection that is not a member of the text's own union is not read
    'Promise<A & A>',
    '{ a: A & A; }',
    '(a: A & A) => void',
    'Array<(() => void) & (() => void)>',
    // a text whose brackets or quotes do not pair up is not taken apart
    '(A & A',
    'A & A)',
    "'A & A",
    '',
  ])('%s is returned as it stands', (text) => {
    expect(withoutRepeatedIntersectionMembers(text)).toBe(text);
  });
});

describe('#750 supertypeName', () => {
  it('reads a name written alone', () => {
    expect(supertypeName('ErrorBody')).toBe('ErrorBody');
    expect(supertypeName('  ErrorBody ')).toBe('ErrorBody');
    expect(supertypeName('\\Acme\\ErrorBody')).toBe('ErrorBody');
    expect(supertypeName('$Base_1')).toBe('$Base_1');
  });

  it('reads no supertype out of an instantiation or anything else', () => {
    for (const entry of [
      'Partial<ErrorBody>',
      "Omit<ErrorBody, 'code'>",
      'List<ErrorBody>',
      'Base<T>',
      'Generic[T]',
      'ns.ErrorBody',
      'crate::ErrorBody',
      'ErrorBody | null',
      'ErrorBody[]',
      '?ErrorBody',
      '',
      ' ',
      '123',
    ]) {
      expect(supertypeName(entry), entry).toBeUndefined();
    }
  });
});

describe('#750 declaredTypes', () => {
  it('indexes each type with its members', () => {
    const types = declaredTypes(
      snapshot(
        type('Pet', { extends: [] }),
        field('Pet', 'id', 'string'),
        symbol('service_accessor', 'PetsClient'),
        symbol('property', 'PetsClient.baseUrl', { ownerFqName: 'PetsClient', typeRef: { name: 'string' } }),
        callable('PetsClient.get', 'string'),
        symbol('enum', 'Status'),
        symbol('enum_member', 'Status.Active', { ownerFqName: 'Status', value: 'active' }),
        type('Id', { aliasOf: 'string' }),
      ),
    );
    expect([...types.keys()].sort()).toEqual(['Id', 'Pet', 'PetsClient', 'Status']);
    expect(types.get('Pet')?.members.map((member) => member.fqName)).toEqual(['Pet.id']);
    expect(types.get('PetsClient')?.members.map((member) => member.fqName)).toEqual(['PetsClient.baseUrl']);
    // A method and an enum member are owned, and are not members a type is built from.
    expect(types.get('Status')).toMatchObject({ members: [], ownsSymbols: true });
    expect(types.get('Id')).toMatchObject({ members: [], ownsSymbols: false });
  });

  it('keeps the members of an owner the snapshot has no symbol for', () => {
    const types = declaredTypes(snapshot(field('Orphan', 'id', 'string')));
    expect(types.get('Orphan')?.symbol).toBeUndefined();
    expect(types.get('Orphan')?.members).toHaveLength(1);
  });

  it('tells an alias with recorded members from one recorded by name', () => {
    const types = declaredTypes(
      snapshot(
        type('Options', { extends: [], aliasOf: '{ name: string; }' }),
        field('Options', 'name', 'string', { optional: false }),
        type('Empty', { extends: [], aliasOf: '{}' }),
        type('Union', { aliasOf: 'A | B' }),
        type('BeforeTheKeys'),
        type('Iface', { extends: [] }),
        type('EmptyIfaceBeforeTheKeys'),
        type('IfaceBeforeTheKeys'),
        field('IfaceBeforeTheKeys', 'id', 'string'),
        symbol('service_accessor', 'Client'),
      ),
    );
    const read = (name: string) => [isObjectAlias(types.get(name)), isRecordedByNameOnly(types.get(name))];
    expect(read('Options')).toEqual([true, false]);
    expect(read('Empty')).toEqual([true, false]);
    expect(read('Union')).toEqual([false, true]);
    expect(read('BeforeTheKeys')).toEqual([false, true]);
    expect(read('Iface')).toEqual([false, false]);
    // An empty interface of an older snapshot cannot be told from a bare alias.
    expect(read('EmptyIfaceBeforeTheKeys')).toEqual([false, true]);
    expect(read('IfaceBeforeTheKeys')).toEqual([false, false]);
    expect(read('Client')).toEqual([false, false]);
    expect(read('Missing')).toEqual([false, false]);
  });
});

describe('#750 declaresSupertype', () => {
  const types = declaredTypes(
    snapshot(
      type('ErrorBody', { extends: [] }),
      type('DetailedErrorBody', { extends: ['ErrorBody'] }),
      type('VeryDetailedErrorBody', { extends: ['Timestamped', 'DetailedErrorBody'] }),
      type('Timestamped', { extends: [] }),
      type('PartialBody', { extends: ['Partial<ErrorBody>'] }),
      type('BoxedBody', { extends: ['Box<ErrorBody>'] }),
      type('Namespaced', { extends: ['\\Acme\\ErrorBody'] }),
      type('Intersected', { extends: ['ErrorBody'], aliasOf: 'ErrorBody & { details?: string; }' }),
      type('ViaUndeclared', { extends: ['NotExported'] }),
      type('Loop1', { extends: ['Loop2'] }),
      type('Loop2', { extends: ['Loop1', 'ErrorBody'] }),
      type('Self', { extends: ['Self'] }),
      type('BeforeTheKeys'),
    ),
  );

  it.each([
    ['DetailedErrorBody', 'ErrorBody', true],
    ['VeryDetailedErrorBody', 'ErrorBody', true],
    ['VeryDetailedErrorBody', 'DetailedErrorBody', true],
    ['VeryDetailedErrorBody', 'Timestamped', true],
    ['Namespaced', 'ErrorBody', true],
    ['Intersected', 'ErrorBody', true],
    ['Loop1', 'ErrorBody', true],
    ['Loop1', 'Loop2', true],
    ['ViaUndeclared', 'NotExported', true],
    // the other way, and unrelated types
    ['ErrorBody', 'DetailedErrorBody', false],
    ['DetailedErrorBody', 'Timestamped', false],
    ['DetailedErrorBody', 'VeryDetailedErrorBody', false],
    // an instantiation declares no supertype
    ['PartialBody', 'ErrorBody', false],
    ['BoxedBody', 'ErrorBody', false],
    ['BoxedBody', 'Box', false],
    // a type is not its own supertype, declared so or not
    ['ErrorBody', 'ErrorBody', false],
    ['Self', 'Self', false],
    ['Loop1', 'Loop1', false],
    // nothing recorded
    ['BeforeTheKeys', 'ErrorBody', false],
    ['Missing', 'ErrorBody', false],
    ['ViaUndeclared', 'ErrorBody', false],
  ])('%s extends %s: %s', (typeName, supertype, expected) => {
    expect(declaresSupertype(types, typeName, supertype)).toBe(expected);
  });

  it('ends on a cycle that never reaches the supertype', () => {
    expect(declaresSupertype(types, 'Loop1', 'Missing')).toBe(false);
    expect(declaresSupertype(types, 'Self', 'ErrorBody')).toBe(false);
  });

  it('reads no supertype from an extends that is not a list of names', () => {
    for (const value of [null, true, 0, 'ErrorBody', {}, [1, null, {}, ['ErrorBody']]]) {
      const malformed = declaredTypes(snapshot(type('Odd', { extends: value as unknown as string[] })));
      expect(declaresSupertype(malformed, 'Odd', 'ErrorBody'), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('#750 inputTypes', () => {
  it('reaches the types a callable takes and the types those are built from', () => {
    const taken = inputTypes(
      snapshot(
        symbol('service_accessor', 'PetsClient'),
        callable('PetsClient.create', 'CreatePetOptions', 'RequestOptions | undefined'),
        callable('PetsClient.get', 'string'),
        symbol('callable', 'PetsClient.list', { ownerFqName: 'PetsClient', returns: { name: 'Promise<Pet[]>' } }),
        type('CreatePetOptions', { extends: ['BaseOptions'] }),
        field('CreatePetOptions', 'owner', 'Owner | null'),
        field('CreatePetOptions', 'tags', 'Record<string, Tag[]>'),
        type('BaseOptions', { extends: [] }),
        field('BaseOptions', 'audit', 'AuditAlias'),
        type('AuditAlias', { aliasOf: 'AuditA | AuditB' }),
        type('AuditA', { extends: [] }),
        type('AuditB', { extends: [] }),
        type('Owner', { extends: [] }),
        type('Tag', { extends: [] }),
        type('RequestOptions', { extends: [] }),
        type('Pet', { extends: [] }),
        field('Pet', 'owner', 'PetOwner'),
        type('PetOwner', { extends: [] }),
      ),
    );
    expect([...taken.keys()].sort()).toEqual([
      'AuditA',
      'AuditAlias',
      'AuditB',
      'BaseOptions',
      'CreatePetOptions',
      'Owner',
      'RequestOptions',
      'Tag',
    ]);
    // What is only returned is not taken, nor is what it is built from.
    expect(taken.has('Pet')).toBe(false);
    expect(taken.has('PetOwner')).toBe(false);
    expect(taken.has('PetsClient')).toBe(false);
  });

  it('credits a type to the first callable that leads to it', () => {
    const taken = inputTypes(
      snapshot(
        callable('PetsClient.first', 'A'),
        callable('PetsClient.second', 'B', 'Shared'),
        type('A', { extends: [] }),
        field('A', 'shared', 'Shared'),
        type('B', { extends: [] }),
        type('Shared', { extends: [] }),
      ),
    );
    expect(Object.fromEntries(taken)).toEqual({
      A: 'PetsClient.first',
      Shared: 'PetsClient.first',
      B: 'PetsClient.second',
    });
  });

  it('takes a constructor as a root, a service class included', () => {
    const taken = inputTypes(
      snapshot(
        symbol('service_accessor', 'PetsClient'),
        symbol('constructor', 'PetsClient.constructor', {
          ownerFqName: 'PetsClient',
          parameters: callable('x', 'ClientOptions').parameters,
        }),
        type('ClientOptions', { extends: [] }),
      ),
    );
    expect(Object.fromEntries(taken)).toEqual({ ClientOptions: 'PetsClient.constructor' });
  });

  it('goes through a class to the types of its properties, not of its methods', () => {
    const taken = inputTypes(
      snapshot(
        callable('PetsClient.send', 'Envelope'),
        symbol('service_accessor', 'Envelope'),
        symbol('property', 'Envelope.body', { ownerFqName: 'Envelope', typeRef: { name: 'Body' } }),
        symbol('callable', 'Envelope.parse', { ownerFqName: 'Envelope', returns: { name: 'Parsed' } }),
        type('Body', { extends: [] }),
        type('Parsed', { extends: [] }),
      ),
    );
    expect([...taken.keys()].sort()).toEqual(['Body', 'Envelope']);
  });

  it('ends on types that refer to themselves and to each other', () => {
    const taken = inputTypes(
      snapshot(
        callable('TreeClient.put', 'Node'),
        type('Node', { extends: ['Node'] }),
        field('Node', 'children', 'Node[]'),
        field('Node', 'a', 'A'),
        type('A', { extends: ['B'], aliasOf: 'B & { a: A; }' }),
        field('A', 'b', 'B'),
        type('B', { extends: ['A'] }),
        field('B', 'a', 'A'),
      ),
    );
    expect([...taken.keys()].sort()).toEqual(['A', 'B', 'Node']);
  });

  it('reaches a type a Partial, a Pick or an Omit takes a part of, and says which members', () => {
    const taken = inputTypes(
      snapshot(
        callable('PetsClient.update', 'Partial<Pet>', "Pick<Owner, 'email'>", "Omit<Tag, 'id'>"),
        type('Pet', { extends: [] }),
        type('Owner', { extends: [] }),
        type('Tag', { extends: [] }),
      ),
    );
    expect([...taken.keys()]).toEqual(['Pet', 'Owner', 'Tag']);
    const supplied = (owner: string, name: string) => [
      taken.member(field(owner, name, 'string')) ?? null,
      taken.requiredMember(field(owner, name, 'string')) ?? null,
    ];
    // A `Partial` takes every member and requires none.
    expect(supplied('Pet', 'name')).toEqual(['PetsClient.update', null]);
    // A `Pick` takes the members it lists, an `Omit` the ones it does not.
    expect(supplied('Owner', 'email')).toEqual(['PetsClient.update', 'PetsClient.update']);
    expect(supplied('Owner', 'ownerId')).toEqual([null, null]);
    expect(supplied('Tag', 'id')).toEqual([null, null]);
    expect(supplied('Tag', 'label')).toEqual(['PetsClient.update', 'PetsClient.update']);
  });

  it('counts a member as supplied when one way to the type keeps it', () => {
    const owner = [type('Owner', { extends: [] })];
    const required = (...callables: CompatSymbol[]) =>
      inputTypes(snapshot(...callables, ...owner)).requiredMember(field('Owner', 'ownerId', 'string'));
    const omitted = 'Omit<Owner, "ownerId">';
    expect(required(callable('C.create', omitted))).toBeUndefined();
    // the same type, whole: in the same callable, a later one, an earlier one
    expect(required(callable('C.create', omitted, 'Owner'))).toBe('C.create');
    expect(required(callable('C.create', omitted), callable('C.put', 'Owner'))).toBe('C.put');
    expect(required(callable('C.put', 'Owner'), callable('C.create', omitted))).toBe('C.put');
    expect(required(callable('C.create', `${omitted} | Owner`))).toBe('C.create');
    // another part that keeps the field
    expect(required(callable('C.create', omitted, 'Omit<Owner, "a">'))).toBe('C.create');
    expect(required(callable('C.create', omitted, 'Pick<Owner, "ownerId">'))).toBe('C.create');
    // parts that do not: a second Omit of it, a Pick of something else, a Partial
    expect(required(callable('C.create', omitted, 'Omit<Owner, "ownerId" | "a">'))).toBeUndefined();
    expect(required(callable('C.create', omitted, 'Pick<Owner, "name">'))).toBeUndefined();
    expect(required(callable('C.create', omitted, 'Partial<Owner>'))).toBeUndefined();
    // ... which is still one callers may supply
    expect(
      inputTypes(snapshot(callable('C.create', omitted, 'Partial<Owner>'), ...owner)).member(
        field('Owner', 'ownerId', 'string'),
      ),
    ).toBe('C.create');
  });

  it('goes on through the members a part keeps, and no others', () => {
    const through = (parameter: string) =>
      [
        ...inputTypes(
          snapshot(
            callable('C.create', parameter),
            type('Owner', { extends: [] }),
            field('Owner', 'name', 'string'),
            field('Owner', 'address', 'Address'),
            field('Owner', 'pets', 'Pet[]'),
            type('Address', { extends: [] }),
            field('Address', 'country', 'Country'),
            type('Country', { extends: [] }),
            type('Pet', { extends: [] }),
          ),
        ).keys(),
      ].sort();
    expect(through('Owner')).toEqual(['Address', 'Country', 'Owner', 'Pet']);
    expect(through('Omit<Owner, "ownerId">')).toEqual(['Address', 'Country', 'Owner', 'Pet']);
    expect(through('Omit<Owner, "address">')).toEqual(['Owner', 'Pet']);
    expect(through('Omit<Owner, "address" | "pets">')).toEqual(['Owner']);
    expect(through('Pick<Owner, "address">')).toEqual(['Address', 'Country', 'Owner']);
    expect(through('Pick<Owner, "name">')).toEqual(['Owner']);
    // A member a caller may leave out is still one whose type they build when they do not.
    expect(through('Partial<Owner>')).toEqual(['Address', 'Country', 'Owner', 'Pet']);
    // A member's own type is taken whole, whatever part its owner is taken in.
    expect(through('Pick<Owner, "address"> | Omit<Owner, "address">')).toEqual(['Address', 'Country', 'Owner', 'Pet']);
  });

  it('takes a supertype, and what an alias stands for, in the part the type is taken in', () => {
    const taken = inputTypes(
      snapshot(
        callable('C.create', 'Omit<Child, "ownerId">'),
        callable('C.update', 'Pick<Named, "name">'),
        callable('C.link', 'Omit<Input, "ownerId">'),
        type('Child', { extends: ['Base'] }),
        type('Base', { extends: [] }),
        // an interface that extends an Omit, and an alias written with one
        type('Named', { extends: ['Omit<Owner, "ownerId">'] }),
        type('Owner', { extends: [] }),
        type('Input', { aliasOf: 'Linked' }),
        type('Linked', { extends: ['Omit<Target, "id">'], aliasOf: 'Omit<Target, "id"> & { note?: string; }' }),
        type('Target', { extends: [] }),
      ),
    );
    const required = (owner: string, name: string) => taken.requiredMember(field(owner, name, 'string')) ?? null;
    // `Omit<Child, 'ownerId'>` leaves out the `ownerId` Child inherits as well.
    expect([required('Child', 'ownerId'), required('Base', 'ownerId')]).toEqual([null, null]);
    expect([required('Child', 'name'), required('Base', 'name')]).toEqual(['C.create', 'C.create']);
    // `Pick<Named, 'name'>`, where Named extends `Omit<Owner, 'ownerId'>`.
    expect([required('Owner', 'name'), required('Owner', 'ownerId'), required('Owner', 'age')]).toEqual([
      'C.update',
      null,
      null,
    ]);
    // Through an alias of a name, to a type whose `extends` and `aliasOf` both name the Omit.
    expect([required('Linked', 'ownerId'), required('Linked', 'note')]).toEqual([null, 'C.link']);
    expect([required('Target', 'id'), required('Target', 'ownerId'), required('Target', 'label')]).toEqual([
      null,
      null,
      'C.link',
    ]);
  });

  it('reads a member by its own name, in quotes or not, from any snapshot of the SDK', () => {
    const taken = inputTypes(
      snapshot(callable('C.create', 'Omit<Owner, "owner-id" | "ownerId">'), type('Owner', { extends: [] })),
    );
    // None of these symbols is in the snapshot: the fields are the ones a candidate added.
    expect(taken.requiredMember(field('Owner', 'owner-id', 'string'))).toBeUndefined();
    expect(taken.requiredMember(field('Owner', '"owner-id"', 'string'))).toBeUndefined();
    expect(taken.requiredMember(field('Owner', "'owner-id'", 'string'))).toBeUndefined();
    expect(taken.requiredMember(field('Owner', 'ownerId', 'string'))).toBeUndefined();
    // A key is a whole name, and a name is the member's own, not its owner's.
    expect(taken.requiredMember(field('Owner', 'owner', 'string'))).toBe('C.create');
    expect(taken.requiredMember(field('Owner', 'ownerIdentity', 'string'))).toBe('C.create');
    expect(taken.requiredMember(field('Other', 'name', 'string'))).toBeUndefined();
    // A symbol that names no owner, or is not what a snapshot holds, is supplied by no one.
    expect(taken.member(symbol('field', 'Owner.name'))).toBeUndefined();
    for (const odd of [null, 1, {}, []]) {
      const member = { ...field('Owner', 'name', 'string'), fqName: odd as never };
      expect(() => taken.member(member), JSON.stringify(odd)).not.toThrow();
      expect(() => taken.requiredMember({ ...member, ownerFqName: odd as never }), JSON.stringify(odd)).not.toThrow();
    }
  });

  it('follows an alias that records its members through the members a part keeps, not through its text again', () => {
    // `type Options = { name: string; address: Address }`, as the extractor records it.
    const options = [
      type('Options', { extends: [], aliasOf: '{ name: string; address: Address; }' }),
      field('Options', 'name', 'string'),
      field('Options', 'address', 'Address'),
      type('Address', { extends: [] }),
    ];
    const through = (parameter: string, ...declared: CompatSymbol[]) =>
      [...inputTypes(snapshot(callable('C.create', parameter), ...declared)).keys()].sort();
    expect(through('Omit<Options, "address">', ...options)).toEqual(['Options']);
    expect(through('Pick<Options, "name">', ...options)).toEqual(['Options']);
    expect(through('Omit<Omit<Options, "x">, "address">', ...options)).toEqual(['Options']);
    expect(through('Partial<Omit<Options, "address">>', ...options)).toEqual(['Options']);
    // The member's type is reached where the part keeps the member, and where the alias is taken whole.
    expect(through('Omit<Options, "name">', ...options)).toEqual(['Address', 'Options']);
    expect(through('Pick<Options, "address">', ...options)).toEqual(['Address', 'Options']);
    expect(through('Partial<Options>', ...options)).toEqual(['Address', 'Options']);
    expect(through('Options', ...options)).toEqual(['Address', 'Options']);
    expect(through('Omit<Options, "address"> | Options', ...options)).toEqual(['Address', 'Options']);

    // `type Options = Named & { address: Address }`: the named part is taken in the part too.
    const intersection = [
      type('Options', { extends: ['Named'], aliasOf: 'Named & { address: Address; }' }),
      field('Options', 'name', 'string'),
      field('Options', 'address', 'Address'),
      type('Named', { extends: [] }),
      field('Named', 'name', 'Label'),
      type('Label', { extends: [] }),
      type('Address', { extends: [] }),
    ];
    expect(through('Omit<Options, "address">', ...intersection)).toEqual(['Label', 'Named', 'Options']);
    expect(through('Omit<Options, "name">', ...intersection)).toEqual(['Address', 'Named', 'Options']);

    // An alias the snapshot records by name alone says nothing but its text: `Options | Other`
    // gives each the part, and an array's element is taken whole.
    const either = [type('Either', { aliasOf: 'Options | Other' }), type('Other', { extends: [] }), ...options];
    expect(through('Omit<Either, "address">', ...either)).toEqual(['Either', 'Options', 'Other']);
    const list = [type('List', { aliasOf: 'Options[]' }), ...options];
    expect(through('Omit<List, "length">', ...list)).toEqual(['Address', 'List', 'Options']);

    // A member under a key in brackets is none the alias records by a name: the text is read.
    const bag = [
      type('Bag', { extends: [], aliasOf: '{ [key: string]: string | Address; name: string; }' }),
      field('Bag', 'name', 'string'),
      type('Address', { extends: [] }),
    ];
    expect(through('Omit<Bag, "name">', ...bag)).toEqual(['Address', 'Bag']);
  });

  it("takes a type of the SDK's own named Partial, Pick or Omit for what the SDK declares", () => {
    const owner = [type('Owner', { extends: [] })];
    const supplied = (parameter: string, ...declared: CompatSymbol[]) => {
      const taken = inputTypes(snapshot(callable('C.send', parameter), ...owner, ...declared));
      return [taken.has('Owner'), taken.requiredMember(field('Owner', 'ownerId', 'string')) ?? null];
    };
    // TypeScript's, where the snapshot declares none.
    expect(supplied('Partial<Owner>')).toEqual([true, null]);
    expect(supplied('Pick<Owner, "name">')).toEqual([true, null]);
    expect(supplied('Omit<Owner, "ownerId">')).toEqual([true, null]);
    // `export type Partial<T> = { value: T }`, a class, an interface: a generic of the SDK's,
    // whose argument is taken whole.
    const boxAlias = type('Partial', { extends: [], aliasOf: '{ value: T; }' });
    expect(supplied('Partial<Owner>', boxAlias, field('Partial', 'value', 'T'))).toEqual([true, 'C.send']);
    expect(supplied('Partial<Owner>', symbol('service_accessor', 'Partial'))).toEqual([true, 'C.send']);
    expect(supplied('Pick<Owner, "name">', type('Pick', { extends: [] }))).toEqual([true, 'C.send']);
    expect(supplied('Omit<Owner, "ownerId">', type('Omit', { aliasOf: 'Pick<T, Exclude<keyof T, K>>' }))).toEqual([
      true,
      'C.send',
    ]);
    // Through a field of the parameter's type, a supertype's entry and what an alias stands for.
    expect(
      supplied('Options', boxAlias, type('Options', { extends: [] }), field('Options', 'owner', 'Partial<Owner>')),
    ).toEqual([true, 'C.send']);
    expect(supplied('Omit<Options, "x">', boxAlias, type('Options', { extends: ['Partial<Owner>'] }))).toEqual([
      true,
      'C.send',
    ]);
    expect(supplied('Omit<Options, "x">', boxAlias, type('Options', { aliasOf: 'Partial<Owner>' }))).toEqual([
      true,
      'C.send',
    ]);
    // Declaring one of the names leaves the other two TypeScript's.
    expect(supplied('Omit<Owner, "ownerId">', boxAlias)).toEqual([true, null]);
    // The declared type is itself one callers build.
    expect(inputTypes(snapshot(callable('C.send', 'Partial<Owner>'), ...owner, boxAlias)).has('Partial')).toBe(true);
  });

  it('ends on types that reach each other in parts', () => {
    const taken = inputTypes(
      snapshot(
        callable('C.put', 'Omit<A, "a">'),
        type('A', { extends: ['Omit<B, "b">'], aliasOf: 'Pick<A, "x" | "y"> & Partial<B>' }),
        field('A', 'self', 'Omit<A, "self">'),
        field('A', 'other', 'Pick<B, "x">[]'),
        type('B', { extends: ['Omit<A, "c">', 'Partial<B>'] }),
        field('B', 'x', 'Partial<A> | Omit<B, "x">'),
      ),
    );
    expect([...taken.keys()].sort()).toEqual(['A', 'B']);
    expect(taken.member(field('A', 'a', 'string'))).toBe('C.put');
  });

  it('reaches nothing in a snapshot written before the keys existed, beyond what its fields say', () => {
    const taken = inputTypes(
      snapshot(
        callable('PetsClient.create', 'CreatePetOptions', 'UpdatePetOptions'),
        type('CreatePetOptions'),
        type('UpdatePetOptions'),
        field('UpdatePetOptions', 'owner', 'Owner'),
        type('Owner'),
        type('Unrelated'),
      ),
    );
    expect([...taken.keys()].sort()).toEqual(['CreatePetOptions', 'Owner', 'UpdatePetOptions']);
  });

  it('reads past a parameter, a member or a key that is not what a snapshot holds', () => {
    const odd = [null, true, 0, 'Owner', [], ['Owner'], {}, { name: 1 }, { name: null }, { type: { name: 'Owner' } }];
    for (const value of odd) {
      const label = JSON.stringify(value);
      const build = () =>
        inputTypes(
          snapshot(
            symbol('callable', 'C.a', { parameters: value as never }),
            symbol('callable', 'C.b', { parameters: [value as never, { type: value } as never] }),
            callable('C.c', 'Options'),
            type('Options', { extends: value as never, aliasOf: value as never }),
            symbol('field', 'Options.x', { ownerFqName: 'Options', typeRef: value as never }),
            type('Owner', { extends: [] }),
          ),
        );
      expect(build, label).not.toThrow();
      expect(build().has('Options'), label).toBe(true);
    }
  });
});

/**
 * #752: the members a value of a type has, each required or not, when the
 * snapshot records them all. The parameter rule compares two types by them,
 * so anything short of a whole record is no record.
 */
describe('#752 recordedMembers', () => {
  const whole = (name: string, extra: Partial<CompatSymbol> = {}) =>
    type(name, { extends: [], hasUnlistedMembers: false, ...extra });
  const optional = (owner: string, name: string, typeText = 'number') =>
    field(owner, name, typeText, { optional: true });
  const required = (owner: string, name: string, typeText = 'string') =>
    field(owner, name, typeText, { optional: false });
  const members = (typeName: string, ...symbols: CompatSymbol[]) => {
    const read = recordedMembers(declaredTypes(snapshot(...symbols)), typeName);
    return (
      read &&
      Object.fromEntries([...read].map(([name, member]) => [name, `${member.optional ? '?' : ''}${member.type}`]))
    );
  };

  it('reads the fields of a type recorded whole, each with its type and whether it may be left out', () => {
    expect(members('Options', whole('Options'), optional('Options', 'timeout'), required('Options', 'name'))).toEqual({
      timeout: '?number',
      name: 'string',
    });
    expect(members('Empty', whole('Empty'))).toEqual({});
    // A member's name is what follows the type's, dots and all.
    expect(members('Options', whole('Options'), optional('Options', 'a.b'))).toEqual({ 'a.b': '?number' });
    // A second symbol of a name adds nothing.
    expect(
      members('Options', whole('Options'), optional('Options', 'timeout'), required('Options', 'timeout')),
    ).toEqual({ timeout: '?number' });
  });

  it('reads the members a type inherits beside its own, whichever of the two the extractor lists them under', () => {
    const base = [whole('Base'), optional('Base', 'timeout')];
    // Listed under the supertype only (a class that declares its own properties).
    expect(members('Retry', ...base, whole('Retry', { extends: ['Base'] }), optional('Retry', 'maxRetries'))).toEqual({
      maxRetries: '?number',
      timeout: '?number',
    });
    // Listed under the subtype as well, with the type the subtype gives it (TypeScript).
    expect(
      members(
        'Retry',
        ...base,
        whole('Retry', { extends: ['Base'] }),
        required('Retry', 'timeout', '5'),
        optional('Retry', 'maxRetries'),
      ),
    ).toEqual({ timeout: '5', maxRetries: '?number' });
    // Through a chain, and through PHP's namespace.
    expect(
      members(
        'Leaf',
        ...base,
        whole('Mid', { extends: ['\\Acme\\Base'] }),
        required('Mid', 'name'),
        whole('Leaf', { extends: ['Mid'] }),
      ),
    ).toEqual({ name: 'string', timeout: '?number' });
  });

  it('reads a member two supertypes declare alike, and settles none they declare differently', () => {
    const left = [whole('Left'), optional('Left', 'timeout')];
    const both = (right: CompatSymbol) => [
      ...left,
      whole('Right'),
      right,
      whole('Both', { extends: ['Left', 'Right'] }),
    ];
    expect(members('Both', ...both(optional('Right', 'timeout')))).toEqual({ timeout: '?number' });
    expect(members('Both', ...both(required('Right', 'timeout', 'number')))).toBeUndefined();
    expect(members('Both', ...both(optional('Right', 'timeout', 'string')))).toBeUndefined();
    // The subtype's own record of the member settles it.
    expect(
      members('Both', ...both(optional('Right', 'timeout', 'string')), required('Both', 'timeout', 'never')),
    ).toEqual({ timeout: 'never' });
  });

  it.each<[string, CompatSymbol[]]>([
    ['a type the snapshot does not declare', []],
    ['a type recorded by name only', [type('Options')]],
    ['a type alias recorded by its text', [type('Options', { aliasOf: 'string' })]],
    ['a type with `extends` that does not say its fields are all there is', [type('Options', { extends: [] })]],
    ['a type with members its fields do not list', [type('Options', { extends: [], hasUnlistedMembers: true })]],
    ['a class', [symbol('service_accessor', 'Options', { extends: [], hasUnlistedMembers: false })]],
    ['an enum', [symbol('enum', 'Options', { extends: [], hasUnlistedMembers: false })]],
    ['a field of unknown optionality', [whole('Options'), field('Options', 'timeout', 'number')]],
    [
      'a field without a type',
      [whole('Options'), symbol('field', 'Options.timeout', { ownerFqName: 'Options', optional: true })],
    ],
    [
      'a property among its members',
      [
        whole('Options'),
        symbol('property', 'Options.timeout', { ownerFqName: 'Options', typeRef: { name: 'number' }, optional: true }),
      ],
    ],
    [
      'a member named otherwise than under the type',
      [whole('Options'), field('Options', 'timeout', 'number', { fqName: 'timeout', optional: true })],
    ],
    ['a member with no name after the type', [whole('Options'), field('Options', '', 'number', { optional: true })]],
    ['a supertype the snapshot does not declare', [whole('Options', { extends: ['Elsewhere'] })]],
    ['a supertype that is an instantiation', [whole('Base'), whole('Options', { extends: ['Partial<Base>'] })]],
    ['a supertype recorded by name only', [type('Base'), whole('Options', { extends: ['Base'] })]],
    [
      'a supertype with members its fields do not list',
      [type('Base', { extends: [], hasUnlistedMembers: true }), whole('Options', { extends: ['Base'] })],
    ],
    [
      'a supertype with a field of unknown optionality',
      [whole('Base'), field('Base', 'timeout', 'number'), whole('Options', { extends: ['Base'] })],
    ],
    [
      'a supertype two levels up that is not recorded',
      [whole('Mid', { extends: ['Elsewhere'] }), whole('Options', { extends: ['Mid'] })],
    ],
  ])('records nothing for %s', (_, symbols) => {
    expect(members('Options', ...symbols)).toBeUndefined();
  });

  it.each([[true], [1], ['false'], [null], [[]], [{}]])(
    'takes only `false` for the fields being all there is, not %j',
    (stated) => {
      const marked = type('Options', { extends: [], hasUnlistedMembers: stated as unknown as boolean });
      expect(members('Options', marked, optional('Options', 'timeout'))).toBeUndefined();
    },
  );

  it.each([[true], [1], ['Base'], [null], [{}], [[null]], [[1]], [[['Base']]]])(
    'records nothing for a type whose `extends` is %j',
    (entries) => {
      const odd = whole('Options', { extends: entries as unknown as string[] });
      expect(members('Options', whole('Base'), odd, optional('Options', 'timeout'))).toBeUndefined();
    },
  );

  it('reads each type of a chain once, so a type that extends itself ends', () => {
    expect(members('Loop', whole('Loop', { extends: ['Loop'] }), optional('Loop', 'timeout'))).toEqual({
      timeout: '?number',
    });
    const ping = [whole('Ping', { extends: ['Pong'] }), optional('Ping', 'a')];
    const pong = [whole('Pong', { extends: ['Ping'] }), optional('Pong', 'b')];
    expect(members('Ping', ...ping, ...pong)).toEqual({ a: '?number', b: '?number' });
    expect(members('Pong', ...ping, ...pong)).toEqual({ b: '?number', a: '?number' });

    // A diamond 25 levels deep: 2^25 ways up, 50 types.
    const levels = 25;
    const diamond = Array.from({ length: levels }, (_, level) =>
      ['L', 'R'].map((sideName) =>
        whole(`${sideName}${level}`, { extends: level === levels - 1 ? [] : [`L${level + 1}`, `R${level + 1}`] }),
      ),
    ).flat();
    const started = Date.now();
    expect(members('L0', ...diamond, optional(`L${levels - 1}`, 'timeout'))).toEqual({ timeout: '?number' });
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('#752 namesWithArguments, asked for one kind of bracket', () => {
  it.each<[string, string[]]>([
    ['Page<Pet>', ['Page']],
    ['Page<Pet, Cursor> | null', ['Page']],
    ['Record<string, models.Page<Pet>[]>', ['Record', 'models.Page']],
    ['Partial<Options>', ['Partial']],
    // A type that is indexed takes no type arguments, nor does a call.
    ['Options["timeout"]', []],
    ['Options[Keys]', []],
    ['list[Foo]', []],
    ['T.nilable(Foo)', []],
    ['{ retry(attempt: number): void; }', []],
    ['(page: Page) => void', []],
    ['Page<>', []],
  ])('%j hands type arguments to %j', (text, expected) => {
    expect(namesWithArguments(text, '<')).toEqual(expected);
  });

  it('reads every kind where none is asked for, as before', () => {
    expect(namesWithArguments('Options["timeout"] | list[Foo] | Page<Pet> | T.nilable(Foo)')).toEqual([
      'Options',
      'list',
      'Page',
      'T.nilable',
    ]);
    expect(namesWithArguments('{ body: Foo; }', '<[(')).toEqual([]);
  });
});

describe('#752 declaredTypes: the members of an enum', () => {
  it('keeps them apart from the fields, under the enum that owns them', () => {
    const types = declaredTypes(
      snapshot(
        symbol('enum', 'Status'),
        symbol('enum_member', 'Status.Active', { ownerFqName: 'Status', value: 'active' }),
        symbol('enum_member', 'Status.Gone', { ownerFqName: 'Status', value: 'gone' }),
        type('Options', { extends: [] }),
        field('Options', 'timeout', 'number'),
      ),
    );
    expect(types.get('Status')?.enumMembers.map((member) => member.fqName)).toEqual(['Status.Active', 'Status.Gone']);
    expect(types.get('Status')?.members).toEqual([]);
    expect(types.get('Options')?.enumMembers).toEqual([]);
    expect(types.get('Options')?.members.map((member) => member.fqName)).toEqual(['Options.timeout']);
  });
});

describe('#752 recordedEnumMembers', () => {
  const member = (owner: string, name: string, value: unknown) =>
    symbol('enum_member', `${owner}.${name}`, { ownerFqName: owner, value: value as string });
  const values = (typeName: string, ...symbols: CompatSymbol[]) => {
    const read = recordedEnumMembers(declaredTypes(snapshot(...symbols)), typeName);
    return read && Object.fromEntries(read);
  };

  it('reads each member by its own name, with its value', () => {
    expect(
      values('Status', symbol('enum', 'Status'), member('Status', 'Active', 'active'), member('Status', 'Zero', 0)),
    ).toEqual({
      Active: 'active',
      Zero: 0,
    });
    // A member's name is what follows the enum's, dots and all; a second
    // symbol of a name adds nothing.
    expect(values('Status', symbol('enum', 'Status'), member('Status', 'a.b', 1), member('Status', 'a.b', 2))).toEqual({
      'a.b': 1,
    });
  });

  it.each<[string, CompatSymbol[]]>([
    ['no enum of that name', []],
    ['an enum without a member', [symbol('enum', 'Status')]],
    ['members that name an enum no symbol declares', [member('Status', 'Active', 'active')]],
    ['a type alias', [type('Status', { aliasOf: '"active"' })]],
    ['a class', [symbol('service_accessor', 'Status'), member('Status', 'Active', 'active')]],
    ['a member without a value', [symbol('enum', 'Status'), member('Status', 'Active', undefined)]],
    ['a member whose value is a list', [symbol('enum', 'Status'), member('Status', 'Active', ['active'])]],
    ['a member whose value is true', [symbol('enum', 'Status'), member('Status', 'Active', true)]],
    [
      'a member under another name',
      [symbol('enum', 'Status'), symbol('enum_member', 'Active', { ownerFqName: 'Status', value: 'a' })],
    ],
    [
      'a member without a name',
      [symbol('enum', 'Status'), { ...member('Status', 'Active', 'a'), fqName: 1 as unknown as string }],
    ],
  ])('records nothing for %s', (_, symbols) => {
    expect(values('Status', ...symbols)).toBeUndefined();
  });
});

describe('#752 typeParametersOf', () => {
  it('reads the names in order, and none for a symbol without the key', () => {
    expect(typeParametersOf(type('Page', { typeParameters: ['T', 'Cursor'] }))).toEqual(['T', 'Cursor']);
    expect(typeParametersOf(type('Options'))).toEqual([]);
    expect(typeParametersOf(type('Options', { typeParameters: undefined }))).toEqual([]);
    expect(typeParametersOf(type('Options', { typeParameters: [] }))).toEqual([]);
  });

  it.each([[null], [true], ['T'], [1], [{}], [[1]], [['T', null]], [[['T']]]])(
    'reads nothing where the key holds %j',
    (value) => {
      expect(typeParametersOf(type('Page', { typeParameters: value as unknown as string[] }))).toBeUndefined();
    },
  );
});

describe('#752 ownRecord', () => {
  const optional = (owner: string, name: string, typeText = 'number') =>
    field(owner, name, typeText, { optional: true });
  const record = (typeName: string, ...symbols: CompatSymbol[]) => {
    const read = ownRecord(declaredTypes(snapshot(...symbols)), typeName);
    return (
      read && {
        members: Object.fromEntries(
          [...read.members].map(([name, member]) => [name, `${member.optional ? '?' : ''}${member.type}`]),
        ),
        supertypes: read.supertypes,
        unlistedMembers: read.unlistedMembers,
      }
    );
  };

  it('reads a type whose fields are all there is as `recordedMembers` does, less what it inherits', () => {
    const base = [type('Base', { extends: [], hasUnlistedMembers: false }), optional('Base', 'name', 'string')];
    const options = [type('Options', { extends: ['Base'], hasUnlistedMembers: false }), optional('Options', 'timeout')];
    expect(record('Options', ...base, ...options)).toEqual({
      members: { timeout: '?number' },
      supertypes: ['Base'],
      unlistedMembers: [],
    });
    expect(recordedMembers(declaredTypes(snapshot(...base, ...options)), 'Options')?.size).toBe(2);
    // The texts are not read beside `false`: the fields are the record.
    expect(
      record('Options', type('Options', { extends: [], hasUnlistedMembers: false, unlistedMembers: ['(): void'] })),
    ).toEqual({ members: {}, supertypes: [], unlistedMembers: [] });
  });

  it('answers where `recordedMembers` does not: members no field lists, a supertype that is no name alone', () => {
    const open = type('Options', {
      extends: ['Partial<Base>', 'Elsewhere'],
      hasUnlistedMembers: true,
      unlistedMembers: ['[key: string]: unknown', '(attempt: number): void'],
    });
    const symbols = [
      open,
      optional('Options', 'timeout'),
      field('Options', 'name', 'string', { optional: false, resolvedType: 'string | undefined' }),
    ];
    expect(recordedMembers(declaredTypes(snapshot(...symbols)), 'Options')).toBeUndefined();
    expect(record('Options', ...symbols)).toEqual({
      // A field is read by its resolved type where it carries one.
      members: { timeout: '?number', name: 'string | undefined' },
      supertypes: ['Partial<Base>', 'Elsewhere'],
      unlistedMembers: ['[key: string]: unknown', '(attempt: number): void'],
    });
  });

  it.each<[string, CompatSymbol[]]>([
    ['a type the snapshot does not declare', []],
    ['members that name a type no symbol declares', [optional('Options', 'timeout')]],
    ['a type recorded by name only', [type('Options')]],
    ['a type alias recorded by its text', [type('Options', { aliasOf: 'string' })]],
    ['a class', [symbol('service_accessor', 'Options', { extends: [], hasUnlistedMembers: false })]],
    ['an enum', [symbol('enum', 'Options', { extends: [], hasUnlistedMembers: false })]],
    ['a type that does not say whether its fields are all there is', [type('Options', { extends: [] })]],
    [
      'a type that says so with something else',
      [type('Options', { extends: [], hasUnlistedMembers: 'false' as unknown as boolean })],
    ],
    ['members no field lists, and no text for them', [type('Options', { extends: [], hasUnlistedMembers: true })]],
    [
      'an empty list of texts for them',
      [type('Options', { extends: [], hasUnlistedMembers: true, unlistedMembers: [] })],
    ],
    [
      'a list that holds something else',
      [
        type('Options', {
          extends: [],
          hasUnlistedMembers: true,
          unlistedMembers: ['(): void', 1] as unknown as string[],
        }),
      ],
    ],
    [
      'a text that is no list',
      [type('Options', { extends: [], hasUnlistedMembers: true, unlistedMembers: '(): void' as unknown as string[] })],
    ],
    [
      'an `extends` that holds something else',
      [type('Options', { extends: ['Base', null] as unknown as string[], hasUnlistedMembers: false })],
    ],
    [
      'a field of unknown optionality',
      [type('Options', { extends: [], hasUnlistedMembers: false }), field('Options', 'timeout', 'number')],
    ],
    [
      'a property among the fields',
      [
        type('Options', { extends: [], hasUnlistedMembers: false }),
        symbol('property', 'Options.timeout', { ownerFqName: 'Options', typeRef: { name: 'number' } }),
      ],
    ],
  ])('records nothing for %s', (_, symbols) => {
    expect(record('Options', ...symbols)).toBeUndefined();
  });
});
