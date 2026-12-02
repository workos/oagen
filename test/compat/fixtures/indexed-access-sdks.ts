/**
 * The SDK pairs of `indexed-access-field-becomes-optional.test.ts` (#791).
 *
 * Each row is one SDK pair. A member of an interface becomes optional in the
 * new SDK (`name: string` → `name?: string`), and a class `Client%` hands a
 * type out through an indexed access by a type parameter (`Events%[K]`). The
 * `%` is the row's number, so that all rows are one SDK and the TypeScript
 * program is built once for each side.
 *
 * A row says what `oagen compat-diff` reports (`lines`) and has a caller
 * written for the old SDK. `breaks` says whether `tsc --strict` refuses that
 * caller against the new SDK. A row whose type parameter can stand for one
 * key only (`single`) has a twin: the same SDK with the literal key in place
 * of the type parameter (`Events%['created']`). The type checker prints that
 * access as the member's type, so the report of the twin is the one the row
 * must have.
 */

export type Side = 'old' | 'new';

/** `text` in the new SDK, `otherwise` in the old one. */
export const inNew = (side: Side, text: string, otherwise = ''): string => (side === 'new' ? text : otherwise);

export interface Row {
  name: string;
  /** The row's declarations, which export a `Client%`. */
  source: (side: Side) => string;
  /** The body of a function that gets the row's `client`. */
  caller: string;
  /** Whether `tsc --strict` refuses the caller against the new SDK. */
  breaks: boolean;
  /** Each line of the report that is not an addition. */
  lines: string[];
  /** Why the report has no line though the caller breaks. */
  unseen?: string;
  /** The one key the type parameter can stand for, as a literal (`'created'`). */
  single?: string;
  /**
   * What the twin reports, where that is not what the row reports: the type
   * checker resolves a generic around the access for the literal key, and the
   * walk does not read that generic.
   */
  literal?: string[];
}

/** The same SDK with the literal key in place of the type parameter `K`. */
export const twinOf = (row: Row): Row => ({
  ...row,
  name: `${row.name} (literal key)`,
  source: (side) => row.source(side).replaceAll('[K]', `[${row.single}]`),
});

// ---------------------------------------------------------------------------
// The parts the rows are made of
// ---------------------------------------------------------------------------

/** `Pet%`, whose `name` the new SDK makes optional. */
const PET = (side: Side): string => `export interface Pet% { id: string; name${inNew(side, '?')}: string }\n`;
/** A `Pet%` that does not change, for a row that changes another type. */
const SAME_PET = 'export interface Pet% { id: string; name: string }\n';
const TOMBSTONE = 'export interface Tombstone% { id: string }\n';
/** The events of most rows: one key, which holds a `Pet%`. */
const EVENTS = 'export interface Events% { created: Pet% }\n';
/** Two keys. Only `created` holds the type that changes. */
const TWO_EVENTS = `${TOMBSTONE}export interface Events% { created: Pet%; removed: Tombstone% }\n`;
/** Only a key whose type does not change. `Pet%` is taken by `create`. */
const OTHER_EVENTS = `${TOMBSTONE}export interface Events% { removed: Tombstone% }\n`;
const NAME = ['breaking field_type_changed Pet%.name'];

/** A listener that is handed `Events%[K]`. */
const on = (constraint = 'keyof Events%'): string =>
  `on<K extends ${constraint}>(event: K, listener: (payload: Events%[K]) => void): void;`;
const CREATE = 'create(pet: Pet%): void;';
/** A caller that reads the member that changes. */
const READ = "client.on('created', (pet) => pet.name.length);";
/** A caller that reads a type that does not change. */
const GONE = "client.on('removed', (gone) => gone.id.length);";
const BUILD = "client.create({ id: '1', name: 'Rex' });";
const KEY = "'created'";

interface Shape {
  /** The declarations beside `Pet%`. `EVENTS` when left out. */
  types?: string | ((side: Side) => string);
  /** The members of `Client%`. */
  client: string;
  /** What `Client%` extends, with the keyword. */
  heritage?: string;
  caller: string;
  breaks: boolean;
  unseen?: string;
  single?: string;
  literal?: string[];
  lines?: string[];
  /** Whether `Pet%` stays the same. The row then changes a type of its own. */
  samePet?: boolean;
}

const row = (name: string, shape: Shape): Row => ({
  name,
  source: (side) => {
    const types = typeof shape.types === 'function' ? shape.types(side) : (shape.types ?? EVENTS);
    const pet = shape.samePet === true ? SAME_PET : PET(side);
    return `${pet}${types}export declare class Client%${shape.heritage ?? ''} { ${shape.client} }\n`;
  },
  caller: shape.caller,
  breaks: shape.breaks,
  lines: shape.lines ?? (shape.breaks && shape.unseen === undefined ? NAME : []),
  ...(shape.unseen === undefined ? {} : { unseen: shape.unseen }),
  ...(shape.single === undefined ? {} : { single: shape.single }),
  ...(shape.literal === undefined ? {} : { literal: shape.literal }),
});

/** A row that is reported: the caller breaks. */
const reported = (name: string, shape: Omit<Shape, 'breaks'>): Row => row(name, { ...shape, breaks: true });
/** A row that must stay without a line: the caller compiles against both. */
const silent = (name: string, shape: Omit<Shape, 'breaks'>): Row => row(name, { ...shape, breaks: false });
/** A row that is not reported though the caller breaks, with the reason. */
const missed = (name: string, unseen: string, shape: Omit<Shape, 'breaks' | 'unseen'>): Row =>
  row(name, { ...shape, breaks: true, unseen });

// ---------------------------------------------------------------------------
// Why a row is not reported though its caller breaks
// ---------------------------------------------------------------------------

export const NO_CONSTRAINT =
  'the type parameter stands in no parameter, and a return has no list of its own: the snapshot records its constraint nowhere';
export const CLASS_PARAMETER =
  "the constraint names a type parameter of the class the method comes from (`keyof T`), and a class's symbol records no type parameters and no supertype";
export const NO_DEFINITE_KEYS = 'the constraint does not give a definite set of keys';
export const LITERAL_KEY_AFTER = 'a literal key on what the access hands out (`Events[K]["owner"]`) is not read';
export const GENERIC_TYPE =
  'the indexed type is written with type arguments, and the access is read only for a type that takes none';
export const GENERIC_FUNCTION = 'the method is a member of an interface, whose text is a generic function type';
export const NO_MEMBER_LIST =
  'the snapshot records no member list for the indexed type (a union, a type that extends an instantiation)';
export const OWN_MEMBER =
  "the member that changes is the indexed type's own, and the access is read for what its members hold";
export const LIBRARY_GENERIC = 'a generic of a library over a type parameter (`Parameters<F>`, `ReturnType<F>`)';
export const NOT_A_PARAMETER = 'the index is not a type parameter alone (`K & keyof Events`)';
export const TYPE_ARGUMENT =
  'the type parameter is an argument of a generic the SDK declares, and a generic written with a local name is read without its arguments';
export const NUMBER_NAME =
  "an alias records a member by the type checker's name, which is the same for the string `'404'` and the number `404`";
export const RESOLVED_FOR_A_LITERAL_KEY =
  'the type checker resolves the generic around the access once the key is known, and the walk reads only `NonNullable`, `Exclude` of `null` or `undefined`, and `Awaited`';
export const CAN_HAVE_A_THEN =
  'the snapshot does not show that the member has no `then`, so what `Awaited` of it comes to is not known';
export const SHADOWED =
  'the text of the method lists the name as one of its own (a type parameter), so the name is not read as the type the snapshot declares';

// ---------------------------------------------------------------------------
// The rows
// ---------------------------------------------------------------------------

const ISSUE: Row[] = [
  reported("the issue's listener", { client: on(), caller: READ, single: KEY }),
  reported("the issue's return", {
    client: 'latest<K extends keyof Events%>(event: K): Events%[K];',
    caller: "client.latest('created').name.length;",
    single: KEY,
  }),
];

const CONTROLS: Row[] = [
  silent('a parameter callers build', {
    client: 'emit<K extends keyof Events%>(event: K, payload: Events%[K]): void;',
    caller: "client.emit('created', { id: '1', name: 'Rex' });",
    single: KEY,
  }),
  silent('the indexed type holds no type that changes', {
    types: OTHER_EVENTS,
    client: `${on()} ${CREATE}`,
    caller: `${GONE} ${BUILD}`,
    single: "'removed'",
  }),
  silent('a literal key of a member that does not change', {
    types: TWO_EVENTS,
    client: on("'removed'"),
    caller: GONE,
    single: "'removed'",
  }),
  silent("a type parameter of a class, which the SDK chooses and not the caller's call", {
    types: `${TWO_EVENTS}export declare class Channel%<K extends keyof Events%> {
  on(listener: (payload: Events%[K]) => void): void;
  latest(): Events%[K];
}
`,
    client: "removed(): Channel%<'removed'>;",
    caller: 'client.removed().on((gone) => gone.id.length); client.removed().latest().id.length;',
  }),
  silent("a type parameter of the class in the constraint, another one's argument in the access", {
    types: `${TWO_EVENTS}export declare class Emitter%<T, U extends Record<keyof T, unknown>> {
  on<K extends keyof T>(event: K, listener: (payload: U[K]) => void): void;
}
`,
    client: '',
    heritage: " extends Emitter%<Pick<Events%, 'removed'>, Events%>",
    caller: GONE,
  }),
  missed('a type parameter of the method has the name of the type the member holds', SHADOWED, {
    client: 'on<K extends keyof Events%, Pet%>(event: K, listener: (payload: Events%[K], extra: Pet%) => void): void;',
    caller: "client.on('created', (pet) => pet.name.length);",
  }),
];

/** Each way a constraint can give the keys, and a twin that selects only a member that does not change. */
const CONSTRAINTS: Row[] = [
  reported('keyof X', { types: TWO_EVENTS, client: on(), caller: READ }),
  silent('keyof X, of a type that holds only a member that does not change', {
    types: OTHER_EVENTS,
    client: `${on()} ${CREATE}`,
    caller: `${GONE} ${BUILD}`,
    single: "'removed'",
  }),
  reported('one literal', { types: TWO_EVENTS, client: on("'created'"), caller: READ, single: KEY }),
  silent('one literal, of a member that does not change', {
    types: TWO_EVENTS,
    client: on("'removed'"),
    caller: GONE,
    single: "'removed'",
  }),
  reported('two literals', { types: TWO_EVENTS, client: on("'created' | 'removed'"), caller: READ }),
  silent('two literals, of members that do not change', {
    types: `${TOMBSTONE}export interface Events% { created: Pet%; removed: Tombstone%; archived: Tombstone% }\n`,
    client: on("'removed' | 'archived'"),
    caller: GONE,
  }),
  reported('keyof X & string', { types: TWO_EVENTS, client: on('keyof Events% & string'), caller: READ }),
  silent('keyof X & string, of a type that holds only a member that does not change', {
    types: OTHER_EVENTS,
    client: `${on('keyof Events% & string')} ${CREATE}`,
    caller: `${GONE} ${BUILD}`,
    single: "'removed'",
  }),
  silent('keyof X & string, and the member that changes has a number for its key', {
    types: `${TOMBSTONE}export interface Events% { 0: Pet%; removed: Tombstone% }\n`,
    client: on('keyof Events% & string'),
    caller: GONE,
    single: "'removed'",
  }),
  reported('keyof X, and the member that changes has a number for its key', {
    types: `${TOMBSTONE}export interface Events% { 0: Pet%; removed: Tombstone% }\n`,
    client: on(),
    caller: 'client.on(0, (pet) => pet.name.length);',
  }),
  reported('string & keyof X', { types: TWO_EVENTS, client: on('string & keyof Events%'), caller: READ }),
  reported('Extract<keyof X, string>', {
    types: TWO_EVENTS,
    client: on('Extract<keyof Events%, string>'),
    caller: READ,
  }),
  silent('Extract<keyof X, string>, of a type that holds only a member that does not change', {
    types: OTHER_EVENTS,
    client: `${on('Extract<keyof Events%, string>')} ${CREATE}`,
    caller: `${GONE} ${BUILD}`,
    single: "'removed'",
  }),
  reported('a default, which does not limit the choice', {
    types: TWO_EVENTS,
    client: on("keyof Events% = 'removed'"),
    caller: READ,
  }),
  silent('a default, on a constraint that selects a member that does not change', {
    types: TWO_EVENTS,
    client: on("'removed' = 'removed'"),
    caller: GONE,
    single: "'removed'",
  }),
  reported('a const type parameter', {
    client: 'on<const K extends keyof Events%>(event: K, listener: (payload: Events%[K]) => void): void;',
    caller: READ,
    single: KEY,
  }),
  reported('a second type parameter in the list', {
    client: "on<K extends 'created', V = string>(event: K, listener: (payload: Events%[K], extra: V) => void): void;",
    caller: READ,
    single: KEY,
  }),
  reported('an alias of the keys', {
    types: `${TWO_EVENTS}export type EventName% = keyof Events%;\n`,
    client: on('EventName%'),
    caller: READ,
  }),
  silent('an alias of the keys, of a member that does not change', {
    types: `${TWO_EVENTS}export type EventName% = 'removed';\n`,
    client: on('EventName%'),
    caller: GONE,
    single: "'removed'",
  }),
  reported('an alias of an alias of the keys', {
    types: `${TWO_EVENTS}export type EventName% = keyof Events%;\nexport type Topic% = EventName%;\n`,
    client: on('Topic%'),
    caller: READ,
  }),
  reported('keyof an alias of X', {
    types: `${TWO_EVENTS}export type Alias% = Events%;\n`,
    client: 'on<K extends keyof Alias%>(event: K, listener: (payload: Alias%[K]) => void): void;',
    caller: READ,
  }),
  silent('keyof an alias of a type that holds only a member that does not change', {
    types: `${OTHER_EVENTS}export type Alias% = Events%;\n`,
    client: `on<K extends keyof Alias%>(event: K, listener: (payload: Alias%[K]) => void): void; ${CREATE}`,
    caller: `${GONE} ${BUILD}`,
    single: "'removed'",
  }),
  reported('keyof Y, another type whose members X has', {
    types: `${TOMBSTONE}export interface Base% { created: Pet% }
export interface Events% extends Base% { removed: Tombstone% }
`,
    client: 'on<K extends keyof Base%>(event: K, listener: (payload: Events%[K]) => void): void;',
    caller: READ,
    single: KEY,
  }),
  silent('keyof Y, another type with only a member that does not change', {
    types: `${TOMBSTONE}export interface Base% { removed: Tombstone% }
export interface Events% extends Base% { created: Pet% }
`,
    client: 'on<K extends keyof Base%>(event: K, listener: (payload: Events%[K]) => void): void;',
    caller: GONE,
    single: "'removed'",
  }),
  missed('keyof Y, another type with an index signature', NO_DEFINITE_KEYS, {
    types: `export interface Base% { [key: string]: unknown }
export interface Events% { [key: string]: Pet% }
`,
    client: 'on<K extends keyof Base%>(event: K, listener: (payload: Events%[K]) => void): void;',
    caller: "client.on('anything', (pet) => pet.name.length);",
  }),
  missed('Exclude<keyof X, …>', NO_DEFINITE_KEYS, {
    types: TWO_EVENTS,
    client: on("Exclude<keyof Events%, 'removed'>"),
    caller: READ,
  }),
  missed('a conditional type', NO_DEFINITE_KEYS, {
    client: on("(Events% extends object ? 'created' : never)"),
    caller: READ,
  }),
  missed('a generic alias of the keys', NO_DEFINITE_KEYS, {
    types: `${EVENTS}export type Keys%<T> = keyof T;\n`,
    client: on('Keys%<Events%>'),
    caller: READ,
  }),
  // The type checker resolves an access over an index signature where the
  // type parameter is a string for sure: the snapshot records `Pet%`.
  reported('string, over an index signature, which the type checker resolves', {
    types: 'export interface Events% { [key: string]: Pet% }\n',
    client: on('string'),
    caller: "client.on('anything', (pet) => pet.name.length);",
  }),
  missed('no constraint, and an index that is the type parameter amid the keys', NOT_A_PARAMETER, {
    client: 'on<K>(event: K, listener: (payload: Events%[K & keyof Events%]) => void): void;',
    caller: READ,
  }),
  missed('a type parameter that no parameter uses', NO_CONSTRAINT, {
    client: 'pick<K extends keyof Events%>(): Events%[K];',
    caller: "client.pick<'created'>().name.length;",
  }),
  missed('a typed emitter that the client extends', CLASS_PARAMETER, {
    types: `${EVENTS}export declare class Emitter%<T> {
  on<K extends keyof T>(event: K, listener: (payload: T[K]) => void): void;
}
`,
    client: '',
    heritage: ' extends Emitter%<Events%>',
    caller: READ,
  }),
  missed('a typed emitter that the client holds', CLASS_PARAMETER, {
    types: `${EVENTS}export declare class Emitter%<T> {
  on<K extends keyof T>(event: K, listener: (payload: T[K]) => void): void;
}
`,
    client: 'events: Emitter%<Events%>;',
    caller: "client.events.on('created', (pet) => pet.name.length);",
  }),
];

/** Each form of the indexed type. */
const INDEXED_TYPES: Row[] = [
  reported('X an alias of an object type', {
    types: 'export type Events% = { created: Pet% };\n',
    client: on(),
    caller: READ,
    single: KEY,
  }),
  reported('X an alias of an intersection, the member written in place', {
    types: `${TOMBSTONE}export interface Base% { removed: Tombstone% }
export type Events% = Base% & { created: Pet% };
`,
    client: on(),
    caller: READ,
  }),
  reported('X an alias of an intersection, the member of the type it is written with', {
    types: `${TOMBSTONE}export interface Base% { created: Pet% }
export type Events% = Base% & { removed: Tombstone% };
`,
    client: on(),
    caller: READ,
  }),
  reported('X an interface that extends another, the member inherited', {
    types: `${TOMBSTONE}export interface Base% { created: Pet% }
export interface Events% extends Base% { removed: Tombstone% }
`,
    client: on(),
    caller: READ,
  }),
  reported('X a mapped type', {
    types: "export type Events% = { [E in 'created' | 'updated']: Pet% };\n",
    client: on(),
    caller: READ,
  }),
  reported('X a mapped type with ?', {
    types: "export type Events% = { [E in 'created']?: Pet% };\n",
    client: on(),
    caller: "client.on('created', (pet) => pet?.name.length);",
    single: KEY,
  }),
  reported('X a mapped type with -?', {
    types: `export interface Loose% { created?: Pet% }
export type Events% = { [E in keyof Loose%]-?: Loose%[E] };
`,
    client: on(),
    caller: READ,
    single: KEY,
  }),
  reported('X a mapped type with readonly', {
    types: "export type Events% = { readonly [E in 'created']: Pet% };\n",
    client: on(),
    caller: READ,
    single: KEY,
  }),
  reported('X a mapped type whose member type is an indexed access', {
    types: `export interface Models% { pet: Pet% }
export type Events% = { [E in 'created']: Models%['pet'] };
`,
    client: on(),
    caller: READ,
    single: KEY,
  }),
  reported('X with an index signature, under keyof X', {
    types: 'export interface Events% { [key: string]: Pet% }\n',
    client: on(),
    caller: "client.on('anything', (pet) => pet.name.length);",
    single: "'anything'",
  }),
  reported('X with an index signature over numbers, under keyof X', {
    types: 'export interface Events% { [key: number]: Pet% }\n',
    client: on(),
    caller: 'client.on(0, (pet) => pet.name.length);',
    single: '0',
  }),
  reported('X with an index signature and a named member, the member', {
    types: 'export interface Events% { [key: string]: unknown; created: Pet% }\n',
    client: on(),
    caller: READ,
  }),
  reported('X with an index signature and a named member, the signature', {
    types: `${TOMBSTONE}export interface Events% { [key: string]: Pet% | Tombstone%; removed: Tombstone% }\n`,
    client: on(),
    caller: "client.on('anything', (value) => ('name' in value ? value.name.length : 0));",
  }),
  reported('X with an index signature, under keyof X & string', {
    types: 'export interface Events% { [key: string]: Pet% }\n',
    client: on('keyof Events% & string'),
    caller: "client.on('anything', (pet) => pet.name.length);",
    single: "'anything'",
  }),
  silent('X with an index signature over numbers and a named member, under keyof X & string', {
    types: `${TOMBSTONE}export interface Events% { [key: number]: Pet%; removed: Tombstone% }\n`,
    client: on('keyof Events% & string'),
    caller: GONE,
    single: "'removed'",
  }),
  reported('X with an index signature, a literal key of a named member', {
    types: 'export interface Events% { [key: string]: unknown; created: Pet% }\n',
    client: on("'created'"),
    caller: READ,
    single: KEY,
  }),
  reported('X with an index signature, a literal key of no named member, which the type checker resolves', {
    types: 'export interface Events% { [key: string]: Pet% }\n',
    client: on("'other'"),
    caller: "client.on('other', (pet) => pet.name.length);",
  }),
  // A name that is a string under `keyof X & string`, whatever it starts with.
  ...["'2fa.created'", "'-created'", "'[created]'", "'404'", "'1e3'", "'user.created'"].flatMap((key) => [
    reported(`X an interface with the member ${key}, under keyof X & string`, {
      types: `${TOMBSTONE}export interface Events% { ${key}: Pet%; removed: Tombstone% }\n`,
      client: on('keyof Events% & string'),
      caller: `client.on(${key}, (pet) => pet.name.length);`,
    }),
    key === "'404'"
      ? missed(`X an alias with the member ${key}, under keyof X & string`, NUMBER_NAME, {
          types: `${TOMBSTONE}export type Events% = { ${key}: Pet%; removed: Tombstone% };\n`,
          client: on('keyof Events% & string'),
          caller: `client.on(${key}, (pet) => pet.name.length);`,
        })
      : reported(`X an alias with the member ${key}, under Extract<keyof X, string>`, {
          types: `${TOMBSTONE}export type Events% = { ${key}: Pet%; removed: Tombstone% };\n`,
          client: on('Extract<keyof Events%, string>'),
          caller: `client.on(${key}, (pet) => pet.name.length);`,
        }),
  ]),
  // A name that is a number, in any form: no string key selects the member.
  ...['404', '1e3', '0x10', '[-1]', '[FIRST%]'].flatMap((key) => [
    silent(`X an interface with the member ${key}, a number, under keyof X & string`, {
      types: `${TOMBSTONE}export declare const FIRST%: 0;\nexport interface Events% { ${key}: Pet%; removed: Tombstone% }\n`,
      client: on('keyof Events% & string'),
      caller: GONE,
      single: "'removed'",
    }),
    silent(`X an alias with the member ${key}, a number, under keyof X & string`, {
      types: `${TOMBSTONE}export declare const FIRST%: 0;\nexport type Events% = { ${key}: Pet%; removed: Tombstone% };\n`,
      client: on('keyof Events% & string'),
      caller: GONE,
      single: "'removed'",
    }),
  ]),
  reported('X with a computed member that is a string constant, under keyof X & string', {
    types: `${TOMBSTONE}export declare const CREATED%: 'created';\nexport interface Events% { [CREATED%]: Pet%; removed: Tombstone% }\n`,
    client: on('keyof Events% & string'),
    caller: READ,
  }),
  reported('X with an index signature over a pattern of strings, under keyof X & string', {
    types: 'export interface Events% { [key: `on${string}`]: Pet% }\n',
    client: on('keyof Events% & string'),
    caller: "client.on('onCreated', (pet) => pet.name.length);",
    single: "'onCreated'",
  }),
  silent('X with an index signature over symbols and a named member, under keyof X & string', {
    types: `${TOMBSTONE}export interface Events% { [key: symbol]: Pet%; removed: Tombstone% }\n`,
    client: on('keyof Events% & string'),
    caller: GONE,
    single: "'removed'",
  }),
  reported('X with a method', {
    types: 'export interface Events% { latest(): Pet% }\n',
    client: on(),
    caller: "client.on('latest', (latest) => latest().name.length);",
    single: "'latest'",
  }),
  // The type of a class's property is handed out, whoever indexes the class.
  reported("X a class, whose property's type is read with no access", {
    types: 'export declare class Events% { created: Pet%; }\n',
    client: on(),
    caller: READ,
  }),
  missed('X a union of two types', NO_MEMBER_LIST, {
    types: `export interface First% { created: Pet%; extra: string }
export interface Second% { created: Pet% }
export type Events% = First% | Second%;
`,
    client: on(),
    caller: READ,
  }),
  missed('X an interface that extends an instantiation', NO_MEMBER_LIST, {
    types: 'export interface Events% extends Record<string, unknown> { created: Pet% }\n',
    client: on(),
    caller: READ,
  }),
  missed('X written with type arguments', GENERIC_TYPE, {
    types: 'export interface Events%<T> { created: T }\n',
    client: 'on<K extends keyof Events%<Pet%>>(event: K, listener: (payload: Events%<Pet%>[K]) => void): void;',
    caller: READ,
  }),
  missed('the method on an interface', GENERIC_FUNCTION, {
    types: `${EVENTS}export interface Emitter% { ${on()} }\n`,
    client: 'events: Emitter%;',
    caller: "client.events.on('created', (pet) => pet.name.length);",
  }),
];

const DRAFT = 'export interface Draft% { id?: string; name?: string }\n';
const TAGGED = 'export interface Tagged% { tag: string }\n';

/** Each form of the member the access hands out. Its text is read as any text is. */
const MEMBERS: Row[] = [
  reported('an optional member', {
    types: 'export interface Events% { created?: Pet% }\n',
    client: on(),
    caller: "client.on('created', (pet) => pet?.name.length);",
    single: KEY,
  }),
  reported('an optional member that is a function', {
    types: 'export interface Events% { created?: () => Pet% }\n',
    client: on(),
    caller: "client.on('created', (make) => make && make().name.length);",
    single: KEY,
  }),
  reported('a member that is an array', {
    types: 'export interface Events% { created: Pet%[] }\n',
    client: on(),
    caller: "client.on('created', (pets) => pets.map((pet) => pet.name.length));",
    single: KEY,
  }),
  reported('a member that is a promise', {
    types: 'export interface Events% { created: Promise<Pet%> }\n',
    client: on(),
    caller: "client.on('created', async (pet) => (await pet).name.length);",
    single: KEY,
  }),
  reported('a member that is the type or null', {
    types: 'export interface Events% { created: Pet% | null }\n',
    client: on(),
    caller: "client.on('created', (pet) => pet?.name.length);",
    single: KEY,
  }),
  silent('a member that is a union with a type that can leave the member out', {
    types: `${DRAFT}export interface Events% { created: Pet% | Draft% }\n`,
    client: on(),
    caller: "client.on('created', (pet) => pet.name?.length);",
    single: KEY,
  }),
  reported('a member that is a union with a type a reader tells from it', {
    types: `${TOMBSTONE}export interface Events% { created: Pet% | Tombstone% }\n`,
    client: on(),
    caller: "client.on('created', (value) => ('name' in value ? value.name.length : 0));",
    single: KEY,
  }),
  reported('a member that is an intersection', {
    types: `${TAGGED}export interface Events% { created: Pet% & Tagged% }\n`,
    client: on(),
    caller: READ,
    single: KEY,
  }),
  silent('a member that is an intersection with a type that requires the member', {
    types: 'export interface Events% { created: Pet% & { name: string } }\n',
    client: on(),
    caller: READ,
    single: KEY,
  }),
  reported('a member that is a function that returns the type', {
    types: 'export interface Events% { created: () => Pet% }\n',
    client: on(),
    caller: "client.on('created', (make) => make().name.length);",
    single: KEY,
  }),
  silent('a member that is a function that takes the type', {
    types: 'export interface Events% { created: (pet: Pet%) => void }\n',
    client: on(),
    caller: "client.on('created', (set) => set({ id: '1', name: 'Rex' }));",
    single: KEY,
  }),
  reported('a member that is an object type written in place', {
    types: 'export interface Events% { created: { pet: Pet% } }\n',
    client: on(),
    caller: "client.on('created', (event) => event.pet.name.length);",
    single: KEY,
  }),
  reported("a member that is the SDK's generic that holds its argument", {
    types: `export interface Page%<T> { data: T[] }
export interface Events% { created: Page%<Pet%> }
`,
    client: on(),
    caller: "client.on('created', (page) => page.data[0]!.name.length);",
    single: KEY,
  }),
  silent("a member that is the SDK's generic that takes its argument", {
    types: `export interface Sink%<T> { accept: (value: T) => void }
export interface Events% { created: Sink%<Pet%> }
`,
    client: on(),
    caller: "client.on('created', (sink) => sink.accept({ id: '1', name: 'Rex' }));",
    single: KEY,
  }),
  reported('a member whose type is an indexed access by a literal key', {
    types: `export interface Models% { pet: Pet% }
export interface Events% { created: Models%['pet'] }
`,
    client: on(),
    caller: READ,
    single: KEY,
  }),
  silent('a member that is Partial of the type', {
    types: 'export interface Events% { created: Partial<Pet%> }\n',
    client: on(),
    caller: "client.on('created', (pet) => pet.name?.length);",
    single: KEY,
  }),
  reported('a member that holds the type one level down', {
    types: (side) => `export interface Owner% { id: string; email${inNew(side, '?')}: string }
export interface Holder% { owner: Owner% }
export interface Events% { created: Holder% }
`,
    samePet: true,
    client: on(),
    caller: "client.on('created', (holder) => holder.owner.email.length);",
    lines: ['breaking field_type_changed Owner%.email'],
    single: KEY,
  }),
  reported('two members, one that can leave the member out: each is handed out alone', {
    types: `${DRAFT}export interface Events% { created: Pet%; drafted: Draft% }\n`,
    client: on(),
    caller: READ,
  }),
];

/** Each position the access stands in, and the same position on the side callers build. */
const POSITIONS: Row[] = [
  reported('in a promise', {
    client: 'latest<K extends keyof Events%>(event: K): Promise<Events%[K]>;',
    caller: "client.latest('created').then((pet) => pet.name.length);",
    single: KEY,
  }),
  reported('in an array', {
    client: 'all<K extends keyof Events%>(event: K): Events%[K][];',
    caller: "client.all('created').map((pet) => pet.name.length);",
    single: KEY,
  }),
  reported('beside undefined', {
    client: 'latest<K extends keyof Events%>(event: K): Events%[K] | undefined;',
    caller: "client.latest('created')?.name.length;",
    single: KEY,
  }),
  reported('beside undefined, in a promise', {
    client: 'latest<K extends keyof Events%>(event: K): Promise<Events%[K] | undefined>;',
    caller: "client.latest('created').then((pet) => pet?.name.length);",
    single: KEY,
  }),
  reported('beside a type a reader tells from it', {
    types: `${EVENTS}${TAGGED}`,
    client: 'latest<K extends keyof Events%>(event: K): Events%[K] | Tagged%;',
    caller: "const value = client.latest('created'); if ('name' in value) value.name.length;",
    single: KEY,
  }),
  silent('beside a type that can leave the member out', {
    types: `${EVENTS}${DRAFT}`,
    client: 'latest<K extends keyof Events%>(event: K): Events%[K] | Draft%;',
    caller: "client.latest('created').name?.length;",
    single: KEY,
  }),
  reported('amid a type that says nothing of the member', {
    types: `${EVENTS}${TAGGED}`,
    client: 'latest<K extends keyof Events%>(event: K): Events%[K] & Tagged%;',
    caller: "client.latest('created').name.length;",
    single: KEY,
  }),
  silent('amid a type that requires the member', {
    client: 'latest<K extends keyof Events%>(event: K): Events%[K] & { name: string };',
    caller: "client.latest('created').name.length;",
    single: KEY,
  }),
  reported('in a tuple', {
    client: 'latest<K extends keyof Events%>(event: K): [Events%[K], string];',
    caller: "client.latest('created')[0].name.length;",
    single: KEY,
  }),
  reported('in an object type written in place', {
    client: 'latest<K extends keyof Events%>(event: K): { value: Events%[K] };',
    caller: "client.latest('created').value.name.length;",
    single: KEY,
  }),
  reported('the result of a returned function', {
    client: 'reader<K extends keyof Events%>(event: K): () => Events%[K];',
    caller: "client.reader('created')().name.length;",
    single: KEY,
  }),
  silent('the parameter of a returned function', {
    client: 'writer<K extends keyof Events%>(event: K): (payload: Events%[K]) => void;',
    caller: "client.writer('created')({ id: '1', name: 'Rex' });",
    single: KEY,
  }),
  reported('an optional parameter of an optional listener', {
    client: 'on<K extends keyof Events%>(event: K, listener?: (payload?: Events%[K]) => void): void;',
    caller: "client.on('created', (pet) => pet?.name.length);",
    single: KEY,
  }),
  reported('the rest parameters of a listener, each member a tuple', {
    types: 'export interface Events% { created: [pet: Pet%, at: string] }\n',
    client: 'on<K extends keyof Events%>(event: K, listener: (...args: Events%[K]) => void): void;',
    caller: READ,
    single: KEY,
  }),
  silent('the rest parameters of a method, which callers build', {
    types: 'export interface Events% { created: [pet: Pet%, at: string] }\n',
    client: 'emit<K extends keyof Events%>(event: K, ...args: Events%[K]): void;',
    caller: "client.emit('created', { id: '1', name: 'Rex' }, 'now');",
    single: KEY,
  }),
  silent('the result of a callback, which callers build', {
    client: 'each<K extends keyof Events%>(event: K, build: () => Events%[K]): void;',
    caller: "client.each('created', () => ({ id: '1', name: 'Rex' }));",
    single: KEY,
  }),
  reported("the argument of the SDK's generic alias of a listener", {
    types: `${EVENTS}export type Handler%<T> = (payload: T) => void;\n`,
    client: 'on<K extends keyof Events%>(event: K, handler: Handler%<Events%[K]>): void;',
    caller: READ,
    single: KEY,
  }),
  reported("the argument of the SDK's generic that holds it, returned", {
    types: `${EVENTS}export interface Page%<T> { data: T[] }\n`,
    client: 'list<K extends keyof Events%>(event: K): Page%<Events%[K]>;',
    caller: "client.list('created').data[0]!.name.length;",
    single: KEY,
  }),
  silent("the argument of the SDK's generic that takes it, returned", {
    types: `${EVENTS}export interface Sink%<T> { accept: (value: T) => void }\n`,
    client: 'sink<K extends keyof Events%>(event: K): Sink%<Events%[K]>;',
    caller: "client.sink('created').accept({ id: '1', name: 'Rex' });",
    single: KEY,
  }),
  silent('under Partial', {
    client: 'draft<K extends keyof Events%>(event: K): Partial<Events%[K]>;',
    caller: "client.draft('created').name?.length;",
    single: KEY,
  }),
  reported('under Readonly', {
    client: 'frozen<K extends keyof Events%>(event: K): Readonly<Events%[K]>;',
    caller: "client.frozen('created').name.length;",
    single: KEY,
  }),
  reported('under Omit of another member', {
    client: "anonymous<K extends keyof Events%>(event: K): Omit<Events%[K], 'id'>;",
    caller: "client.anonymous('created').name.length;",
    single: KEY,
  }),
  silent('under Omit of the member', {
    client: "nameless<K extends keyof Events%>(event: K): Omit<Events%[K], 'name'>;",
    caller: "client.nameless('created').id.length;",
    single: KEY,
  }),
  silent('under Omit of another member, an optional member of X', {
    types: 'export interface Events% { created?: Pet% }\n',
    client: "anonymous<K extends keyof Events%>(event: K): Omit<Events%[K], 'id'>;",
    caller: "client.anonymous('created');",
    single: KEY,
  }),
  reported('two type parameters, each over the keys', {
    client: 'pair<K extends keyof Events%, J extends keyof Events%>(first: K, second: J): [Events%[K], Events%[J]];',
    caller: "client.pair('created', 'created')[1].name.length;",
  }),
  reported('one type parameter over two indexed types', {
    types: `${TOMBSTONE}export interface Events% { created: Tombstone% }
export interface Replies% { created: Pet% }
`,
    client: "ask<K extends 'created'>(event: K, listener: (payload: Events%[K]) => void): Replies%[K];",
    caller: "client.ask('created', (gone) => gone.id.length).name.length;",
    single: KEY,
  }),
  missed("the type parameter as the argument of the SDK's generic alias of a listener", TYPE_ARGUMENT, {
    types: `${EVENTS}export type Listener%<K extends keyof Events%> = (payload: Events%[K]) => void;\n`,
    client: 'on<K extends keyof Events%>(event: K, listener: Listener%<K>): void;',
    caller: READ,
  }),
  missed('a literal key on what the access hands out', LITERAL_KEY_AFTER, {
    types: (side) => `export interface Owner% { id: string; email${inNew(side, '?')}: string }
export interface Holder% { owner: Owner% }
export interface Events% { created: Holder% }
`,
    samePet: true,
    client: "owner<K extends keyof Events%>(event: K): Events%[K]['owner'];",
    caller: "client.owner('created').email.length;",
  }),
  missed("Parameters of a type parameter, a library's generic", LIBRARY_GENERIC, {
    types: 'export type Listener% = (pet: Pet%) => void;\n',
    client: 'first<F extends Listener%>(listener: F): Parameters<F>[0];',
    caller: 'client.first((pet: sdk.Pet%) => {}).name.length;',
  }),
  missed("ReturnType of a type parameter, a library's generic", LIBRARY_GENERIC, {
    types: 'export type Factory% = () => Pet%;\n',
    client: 'make<F extends Factory%>(factory: F): ReturnType<F>;',
    caller: "client.make((): sdk.Pet% => ({ id: '1', name: 'Rex' })).name.length;",
  }),
];

/** Another member than the one the access hands out. */
const OTHER_EDITS: Row[] = [
  missed("the indexed type's own member becomes optional", OWN_MEMBER, {
    types: (side) => `export interface Events% { created${inNew(side, '?')}: Pet% }\n`,
    samePet: true,
    client: on(),
    caller: READ,
  }),
  silent("the indexed type's own member becomes optional, beside undefined already", {
    types: (side) => `export interface Events% { created${inNew(side, '?')}: Pet% }\n`,
    samePet: true,
    client: 'latest<K extends keyof Events%>(event: K): Events%[K] | undefined;',
    caller: "client.latest('created')?.name.length;",
  }),
  silent('a member of a type that only a key of a union of two types holds', {
    types: (side) => `export interface Owner% { id: string; email${inNew(side, '?')}: string }
export interface First% { created: Pet%; extra: Owner% }
export interface Second% { created: Pet% }
export type Events% = First% | Second%;
`,
    samePet: true,
    client: on(),
    caller: READ,
  }),
  reported('a member that is retyped as it becomes optional keeps its one line', {
    types: (side) => `export interface ErrorBody% { message: string }
${inNew(side, 'export interface ErrorBodyWithCode% { code?: string; message: string }\n')}export interface Report% { failure${inNew(side, '?: ErrorBodyWithCode%', ': ErrorBody%')} }
export interface Events% { created: Report% }
`,
    samePet: true,
    client: on(),
    caller: "client.on('created', (report) => report.failure.message.length);",
    lines: ['breaking field_type_changed Report%.failure'],
    single: KEY,
  }),
];

/** A `Tombstone%` that has a `name` as well, so that `Pick<Events%[K], 'name'>` is a type. */
const NAMED_EVENTS = (member = 'created: Pet%'): string =>
  `export interface Tombstone% { id: string; name: string }\nexport interface Events% { ${member}; removed: Tombstone% }\n`;

/**
 * A generic around the access: how it is written around a type, how a caller
 * reads `name` off a value `v` of it, and what becomes of the row.
 * `reported`: the caller breaks and the line is there. `compiles`: the
 * generic hands out no `name` that the edit takes away. `resolved`: the type
 * checker resolves it for a literal key only, and the walk does not read it.
 */
const WRAPPERS: [
  name: string,
  write: (type: string) => string,
  read: string,
  fate: 'reported' | 'compiles' | 'resolved',
][] = [
  ['NonNullable<T>', (type) => `NonNullable<${type}>`, 'v.name.length;', 'reported'],
  ['Awaited<T>', (type) => `Awaited<${type}>`, 'v.name.length;', 'reported'],
  ['Exclude<T, undefined>', (type) => `Exclude<${type}, undefined>`, 'v.name.length;', 'reported'],
  ['Exclude<T, null | undefined>', (type) => `Exclude<${type}, null | undefined>`, 'v.name.length;', 'reported'],
  ['NonNullable<Awaited<T>>', (type) => `NonNullable<Awaited<${type}>>`, 'v.name.length;', 'reported'],
  ['Awaited<NonNullable<T>>', (type) => `Awaited<NonNullable<${type}>>`, 'v.name.length;', 'reported'],
  ['Promise<Awaited<T>>', (type) => `Promise<Awaited<${type}>>`, '(await v).name.length;', 'reported'],
  ['NonNullable<T>[]', (type) => `NonNullable<${type}>[]`, 'v[0]!.name.length;', 'reported'],
  ['Readonly<T>', (type) => `Readonly<${type}>`, 'v.name.length;', 'reported'],
  ["Pick<T, 'name'>", (type) => `Pick<${type}, 'name'>`, 'v.name.length;', 'reported'],
  ['ReadonlyArray<T>', (type) => `ReadonlyArray<${type}>`, 'v[0]!.name.length;', 'reported'],
  ['Required<T>', (type) => `Required<${type}>`, 'v.name.length;', 'compiles'],
  ['Partial<T>', (type) => `Partial<${type}>`, 'v.name?.length;', 'compiles'],
  ["Omit<T, 'name'>", (type) => `Omit<${type}, 'name'>`, 'v.id.length;', 'compiles'],
  ['Extract<T, Pet>', (type) => `Extract<${type}, Pet%>`, 'v.name.length;', 'resolved'],
];

/** A position of the generic: the member of the client, and how a caller gets the value `v`. */
const WRAPPED_AT: [name: string, client: (text: string) => string, caller: (read: string) => string][] = [
  [
    'returned',
    (text) => `get<K extends keyof Events%>(event: K): ${text};`,
    (read) => `const v = client.get('created'); ${read}`,
  ],
  [
    'returned in a promise',
    (text) => `get<K extends keyof Events%>(event: K): Promise<${text}>;`,
    (read) => `const v = await client.get('created'); ${read}`,
  ],
  [
    "a listener's payload",
    (text) => `on<K extends keyof Events%>(event: K, listener: (payload: ${text}) => void): void;`,
    (read) => `client.on('created', async (v) => { ${read} });`,
  ],
];

/** One row for a generic around the access at one position, over one member of the events. */
const wrapped = (
  name: string,
  write: (type: string) => string,
  read: string,
  fate: 'reported' | 'compiles' | 'resolved',
  at: (typeof WRAPPED_AT)[number],
  member?: string,
): Row =>
  row(name, {
    types: NAMED_EVENTS(member),
    client: at[1](write('Events%[K]')),
    caller: at[2](read),
    breaks: fate !== 'compiles',
    single: KEY,
    ...(fate === 'resolved' ? { unseen: RESOLVED_FOR_A_LITERAL_KEY, literal: NAME } : {}),
  });

/** A generic around the access that the type checker resolves once the key is known, and its neighbors. */
const WRAPPED: Row[] = [
  ...WRAPPERS.flatMap(([name, write, read, fate]) =>
    WRAPPED_AT.map((at) => wrapped(`${name} around the access, ${at[0]}`, write, read, fate, at)),
  ),
  // The generics the walk resolves, over members they take something out of.
  wrapped(
    'NonNullable<T> over an optional member',
    (type) => `NonNullable<${type}>`,
    'v.name.length;',
    'reported',
    WRAPPED_AT[0],
    'created?: Pet%',
  ),
  wrapped(
    'NonNullable<T> over a member that is the type or null',
    (type) => `NonNullable<${type}>`,
    'v.name.length;',
    'reported',
    WRAPPED_AT[0],
    'created: Pet% | null',
  ),
  wrapped(
    'NonNullable<T> over a member that is a promise',
    (type) => `NonNullable<${type}>`,
    '(await v).name.length;',
    'reported',
    WRAPPED_AT[0],
    'created: Promise<Pet%>',
  ),
  wrapped(
    'Awaited<T> over an optional member',
    (type) => `Awaited<${type}>`,
    'v?.name.length;',
    'reported',
    WRAPPED_AT[0],
    'created?: Pet%',
  ),
  wrapped(
    'Awaited<T> over a member that is the type or null',
    (type) => `Awaited<${type}>`,
    'v?.name.length;',
    'reported',
    WRAPPED_AT[0],
    'created: Pet% | null',
  ),
  wrapped(
    'Awaited<T> over a member that is a promise',
    (type) => `Awaited<${type}>`,
    'v.name.length;',
    'reported',
    WRAPPED_AT[0],
    'created: Promise<Pet%>',
  ),
  wrapped(
    'Awaited<T> over a member that is a promise of a promise or null',
    (type) => `Awaited<${type}>`,
    'v?.name.length;',
    'reported',
    WRAPPED_AT[0],
    'created: Promise<Promise<Pet%> | null>',
  ),
  wrapped(
    'NonNullable<Awaited<T>> over a member that is a promise or undefined',
    (type) => `NonNullable<Awaited<${type}>>`,
    'v.name.length;',
    'reported',
    WRAPPED_AT[0],
    'created: Promise<Pet%> | undefined',
  ),
  wrapped(
    "Omit<NonNullable<T>, 'id'> over an optional member",
    (type) => `Omit<NonNullable<${type}>, 'id'>`,
    'v.name.length;',
    'reported',
    WRAPPED_AT[0],
    'created?: Pet%',
  ),
  reported("NonNullable<T> over a member that is the SDK's alias of the type or null", {
    types: `export type MaybePet% = Pet% | null;\n${NAMED_EVENTS('created: MaybePet%')}`,
    client: WRAPPED_AT[0][1]('NonNullable<Events%[K]>'),
    caller: WRAPPED_AT[0][2]('v.name.length;'),
    single: KEY,
  }),
  reported('Awaited<T> over a member that is a promise or a type a reader tells from it', {
    types: `${TOMBSTONE}export interface Events% { created: Promise<Pet%> | Tombstone%; removed: Tombstone% }\n`,
    client: WRAPPED_AT[0][1]('Awaited<Events%[K]>'),
    caller: WRAPPED_AT[0][2]("if ('name' in v) v.name.length;"),
    single: KEY,
  }),
  reported("Awaited<T> over a member that is the SDK's generic with no then", {
    types: `export interface Page%<T> { data: T[] }\n${NAMED_EVENTS('created: Page%<Pet%>')}`,
    client: WRAPPED_AT[0][1]('Awaited<Events%[K]>'),
    caller: WRAPPED_AT[0][2]('v.data[0]!.name.length;'),
    single: KEY,
  }),
  // A member with a `then` settles to what that method hands on, and not to itself.
  silent('Awaited<T> over a member with a then, which settles to another type', {
    types: `${TOMBSTONE}export interface Later% { pet: Pet%; then(onfulfilled: (value: Tombstone%) => void): void }
export interface Events% { created: Later%; removed: Tombstone% }
`,
    client: WRAPPED_AT[0][1]('Awaited<Events%[K]>'),
    caller: WRAPPED_AT[0][2]('v.id.length;'),
    single: KEY,
  }),
  reported('the same member with no Awaited: the member itself is handed out', {
    types: `${TOMBSTONE}export interface Later% { pet: Pet%; then(onfulfilled: (value: Tombstone%) => void): void }
export interface Events% { created: Later%; removed: Tombstone% }
`,
    client: WRAPPED_AT[0][1]('Events%[K]'),
    caller: WRAPPED_AT[0][2]('v.pet.name.length;'),
    single: KEY,
  }),
  missed('Awaited<T> over a member that is an alias of a promise', CAN_HAVE_A_THEN, {
    types: `export type Later% = Promise<Pet%>;\n${NAMED_EVENTS('created: Later%')}`,
    client: WRAPPED_AT[0][1]('Awaited<Events%[K]>'),
    caller: WRAPPED_AT[0][2]('v.name.length;'),
    single: KEY,
    literal: NAME,
  }),
  missed('Awaited<T> over a member that is an intersection', CAN_HAVE_A_THEN, {
    types: `${TAGGED}${NAMED_EVENTS('created: Pet% & Tagged%')}`,
    client: WRAPPED_AT[0][1]('Awaited<Events%[K]>'),
    caller: WRAPPED_AT[0][2]('v.name.length;'),
    single: KEY,
    literal: NAME,
  }),
  missed('Exclude<T, string>, of a type and not of null or undefined', RESOLVED_FOR_A_LITERAL_KEY, {
    types: NAMED_EVENTS('created: Pet% | string'),
    client: WRAPPED_AT[0][1]('Exclude<Events%[K], string>'),
    caller: WRAPPED_AT[0][2]('v.name.length;'),
    single: KEY,
    literal: NAME,
  }),
];

export const ROWS: Row[] = [
  ...ISSUE,
  ...CONTROLS,
  ...CONSTRAINTS,
  ...INDEXED_TYPES,
  ...MEMBERS,
  ...POSITIONS,
  ...WRAPPED,
  ...OTHER_EDITS,
];

// ---------------------------------------------------------------------------
// Every way a type text is written around the access, at every place
// ---------------------------------------------------------------------------

/** Generics the SDK declares itself, one of each way a declaration can use its parameter. */
const GENERICS = `export interface Page%<T> { data: T[]; next: () => Promise<Page%<T>> }
export interface Sink%<T> { accept: (value: T) => void }
export interface Cell%<T> { value: T; set: (value: T) => void }
export interface Emitter%<T> { on: (listener: (event: T) => void) => void }
export interface Sketch%<T> { value: Partial<T> }
export type Handler%<T> = (event: T) => void;
export type Maker%<T> = () => T;
export type Maybe%<T> = T | null;
export declare class Paged%<T> { data: T[]; }
export interface Named% { name: string }
export interface Tagged% { tag: string }
export interface Draft% { id?: string; name?: string }
export interface Noted% { note?: string }
`;

/** Ways a type text is written around a type `T`. */
export const WRITTEN: [name: string, write: (type: string) => string][] = [
  ['T', (type) => type],
  ['T | null', (type) => `${type} | null`],
  ['T | undefined', (type) => `${type} | undefined`],
  ['NonNullable<T>', (type) => `NonNullable<${type}>`],
  ['Awaited<T>', (type) => `Awaited<${type}>`],
  ['Exclude<T, undefined>', (type) => `Exclude<${type}, undefined>`],
  ['NonNullable<Awaited<T>>', (type) => `NonNullable<Awaited<${type}>>`],
  ['T | Partial<T>', (type) => `${type} | Partial<${type}>`],
  ['T & { name: string }', (type) => `${type} & { name: string }`],
  ['T & { name?: string }', (type) => `${type} & { name?: string }`],
  ['T & { tag: string }', (type) => `${type} & { tag: string }`],
  ['T & Named', (type) => `${type} & Named%`],
  ['T & Tagged', (type) => `${type} & Tagged%`],
  ['T | Draft', (type) => `${type} | Draft%`],
  ['T | T[]', (type) => `${type} | ${type}[]`],
  ['T[] | Draft[]', (type) => `${type}[] | Draft%[]`],
  ['(T & Partial<T>) | null', (type) => `(${type} & Partial<${type}>) | null`],
  ['T | (Named & Tagged)', (type) => `${type} | (Named% & Tagged%)`],
  ['T | (Draft & Noted)', (type) => `${type} | (Draft% & Noted%)`],
  ['Omit<T | null, "id">', (type) => `Omit<${type} | null, "id">`],
  ['T | { id?: string; name?: string }', (type) => `${type} | { id?: string; name?: string }`],
  ['T | { id: string; name: string }', (type) => `${type} | { id: string; name: string }`],
  ['T | Date', (type) => `${type} | Date`],
  ['T | Record<string, string>', (type) => `${type} | Record<string, string>`],
  ['T[]', (type) => `${type}[]`],
  ['readonly T[]', (type) => `readonly ${type}[]`],
  ['[T, string]', (type) => `[${type}, string]`],
  ['{ value: T }', (type) => `{ value: ${type} }`],
  ['{ value?: T }', (type) => `{ value?: ${type} }`],
  ['{ [key: string]: T }', (type) => `{ [key: string]: ${type} }`],
  ['Promise<T>', (type) => `Promise<${type}>`],
  ['Array<T>', (type) => `Array<${type}>`],
  ['Set<T>', (type) => `Set<${type}>`],
  ['Map<string, T>', (type) => `Map<string, ${type}>`],
  ['Record<string, T>', (type) => `Record<string, ${type}>`],
  ['Readonly<T>', (type) => `Readonly<${type}>`],
  ['Partial<T>', (type) => `Partial<${type}>`],
  ['Required<T>', (type) => `Required<${type}>`],
  ['Pick<T, "name">', (type) => `Pick<${type}, "name">`],
  ['Pick<T, "id">', (type) => `Pick<${type}, "id">`],
  ['Omit<T, "id">', (type) => `Omit<${type}, "id">`],
  ['Omit<T, "name">', (type) => `Omit<${type}, "name">`],
  ['() => T', (type) => `() => ${type}`],
  ['(value: T) => void', (type) => `(value: ${type}) => void`],
  ['(value?: T) => void', (type) => `(value?: ${type}) => void`],
  ['(listener: (value: T) => void) => void', (type) => `(listener: (value: ${type}) => void) => void`],
  ['{ get: () => T }', (type) => `{ get: () => ${type} }`],
  ['{ set: (value: T) => void }', (type) => `{ set: (value: ${type}) => void }`],
  ['Page<T>', (type) => `Page%<${type}>`],
  ['Sink<T>', (type) => `Sink%<${type}>`],
  ['Cell<T>', (type) => `Cell%<${type}>`],
  ['Emitter<T>', (type) => `Emitter%<${type}>`],
  ['Sketch<T>', (type) => `Sketch%<${type}>`],
  ['Handler<T>', (type) => `Handler%<${type}>`],
  ['Maker<T>', (type) => `Maker%<${type}>`],
  ['Maybe<T>', (type) => `Maybe%<${type}>`],
  ['Paged<T>, a class', (type) => `Paged%<${type}>`],
  ['AsyncGenerator<T>', (type) => `AsyncGenerator<${type}>`],
  ['WritableStream<T>', (type) => `WritableStream<${type}>`],
];

/** Places a type text stands in a method that declares `K`. Each names the method it declares. */
export const PLACES: [name: string, method: string, client: (text: string) => string][] = [
  ['returned', 'get', (text) => `get<K extends keyof Events%>(event: K): ${text};`],
  ['parameter', 'put', (text) => `put<K extends keyof Events%>(event: K, value: ${text}): void;`],
  [
    "callback's parameter",
    'on',
    (text) => `on<K extends keyof Events%>(event: K, handler: (value: ${text}) => void): void;`,
  ],
  ["callback's result", 'each', (text) => `each<K extends keyof Events%>(event: K, build: () => ${text}): void;`],
];

/** The ways composed with each other: the outer one around the inner one around the access. */
export const COMPOSED = [
  'T | null',
  'T[]',
  'Promise<T>',
  'Record<string, T>',
  'Readonly<T>',
  'Partial<T>',
  'Omit<T, "name">',
  '() => T',
  '(value: T) => void',
  'Page<T>',
  'Sink<T>',
  'Handler<T>',
  'Maybe<T>',
].map((name) => WRITTEN.find((way) => way[0] === name)!);

export interface GridRow extends Row {
  /** The method of `Client%` that the row declares. */
  method: string;
}

/**
 * One generated row: `Pet%.name` becomes optional, and `Events%[K]` stands in
 * `text` at one place. With `access` left out the row is the twin: the
 * literal key in place of the type parameter.
 */
export const generated = (
  place: (typeof PLACES)[number],
  write: (type: string) => string,
  access = "['created']",
): GridRow => ({
  name: `${place[0]}: ${write(`Events${access}`)}`,
  method: place[1],
  source: (side) =>
    `${PET(side)}${EVENTS}${GENERICS}export declare class Client% { ${place[2](write(`Events%${access}`))} }\n`,
  caller: '',
  breaks: false,
  lines: [],
});
