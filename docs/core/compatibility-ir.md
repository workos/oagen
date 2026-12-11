# Compatibility IR

The compatibility IR defines the types used to represent, diff, and classify SDK public API surfaces.

## CompatSnapshot

A full snapshot of an SDK's public API surface.

```ts
interface CompatSnapshot {
  schemaVersion: string;
  source: {
    specSha?: string;
    extractedAt: string;
  };
  policies: CompatPolicyHints;
  symbols: CompatSymbol[];
}
```

## CompatSymbol

A single public API symbol.

```ts
interface CompatSymbol {
  id: string;
  kind: CompatSymbolKind;
  fqName: string;
  ownerFqName?: string;
  displayName: string;
  visibility: "public" | "protected" | "internal";
  stability: "stable" | "unstable" | "deprecated";
  sourceKind: CompatSourceKind;
  operationId?: string;
  schemaName?: string;
  route?: { method: string; path: string };
  parameters?: CompatParameter[];
  returns?: CompatTypeRef;
  typeRef?: CompatTypeRef; // a field's or a property's type
  value?: string | number; // an enum member's value
  isStatic?: boolean; // a callable
  optional?: boolean; // a field: may a caller leave it out
  resolvedType?: string; // a field: its type as the checker resolves it, where typeRef.name reads otherwise
  extends?: string[]; // a type whose members are recorded: its supertypes
  hasUnlistedMembers?: boolean; // such a type: may a value carry more than its fields
  unlistedMembers?: string[]; // such a type: what more, each member as a text
  typeParameters?: string[]; // a type: the names of the type parameters its declaration takes
  aliasOf?: string; // a type alias: the type text it stands for
  localNames?: Record<string, string | null>; // a field or a type: the names its type texts use that the SDK declares and the snapshot does not record
  sourceFile?: string;
}
```

### Symbol Kinds

| Kind               | Description                                                         |
| ------------------ | ------------------------------------------------------------------- |
| `service_accessor` | A service class (e.g., `UserManagement`)                            |
| `callable`         | A method on a service class                                         |
| `constructor`      | A constructor/initializer                                           |
| `field`            | A field on an interface/model, or a member of an object-type alias  |
| `property`         | A property on a class                                               |
| `enum`             | An enum type                                                        |
| `enum_member`      | A member of an enum                                                 |
| `alias`            | An interface, a model class or a type alias (the type's own symbol) |

### Source Kinds

| Source Kind                      | Description                      |
| -------------------------------- | -------------------------------- |
| `generated_service_wrapper`      | Generated from an API service    |
| `generated_model_constructor`    | Generated model constructor      |
| `generated_resource_constructor` | Generated resource constructor   |
| `generated_enum`                 | Generated from an enum schema    |
| `compat_alias`                   | Added for backward compatibility |

### Types and Their Members

A type is a symbol other symbols name as their owner (`ownerFqName`). An interface, a model class and a type alias are each an `alias` symbol; a service class is a `service_accessor`. Eight keys say what the snapshot keeps about a type, beside its name:

| Key                  | On                                | Holds                                                                                                        |
| -------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `optional`           | a `field`                         | whether a caller that builds the owning type may leave the field out (`false`: it must be supplied)          |
| `extends`            | a type whose members are recorded | the supertypes its declaration names, as written; `[]` when it names none                                    |
| `hasUnlistedMembers` | a type whose members are recorded | whether a value may carry members no `field` lists; `false` when the extractor looked and the fields are all |
| `unlistedMembers`    | a type that has such members      | what they are, each as a text (`[key: string]: unknown`), where the extractor has a text for every one       |
| `typeParameters`     | a type that takes type parameters | their names, in the order the declaration takes them                                                         |
| `aliasOf`            | a type alias                      | the type text the alias stands for, as the extractor recorded it                                             |
| `resolvedType`       | a `field`                         | the member's type as the extractor's checker resolves it, where `typeRef.name` reads otherwise               |
| `localNames`         | a `field`, a type, a parameter    | the names its type texts use that the SDK declares itself and the snapshot does not record, each with a text |

Each is left out where it does not apply or is not known, never written as `null`. (A name inside `localNames` may hold `null`: the name is listed, and the extractor has no text for it.)

**Members.** An interface's fields, a model class's fields and the members of a type alias that names an object shape are all `field` symbols under the type, each with its `typeRef` and its `optional`:

```ts
export interface UpdatePetOptions {
  name?: string;
  ownerId: string;
}
export type CreatePetOptions = { name: string; ownerId: string };
```

```jsonc
{ "id": "iface:UpdatePetOptions", "kind": "alias", "extends": [], "hasUnlistedMembers": false }
{ "id": "field:UpdatePetOptions.name", "kind": "field", "typeRef": { "name": "string" }, "optional": true }
{ "id": "field:UpdatePetOptions.ownerId", "kind": "field", "typeRef": { "name": "string" }, "optional": false }
{ "id": "alias:CreatePetOptions", "kind": "alias", "extends": [], "hasUnlistedMembers": false, "aliasOf": "{ name: string; ownerId: string; }" }
{ "id": "field:CreatePetOptions.name", "kind": "field", "typeRef": { "name": "string" }, "optional": false }
{ "id": "field:CreatePetOptions.ownerId", "kind": "field", "typeRef": { "name": "string" }, "optional": false }
```

The `nodeExtractor` records members for an alias whose declared type is one object shape of its own: an object type (`{ name: string }`), what a mapped type comes to (`Omit<Pet, 'id'>`, `Partial<Options>`, `Record<'a' | 'b', string>`, an instantiation of a generic object alias) and an intersection of object types (`Base & { name: string }`). The members are every member the checker resolves for the alias, an intersection's named types' members included, as an interface's fields include the ones it inherits. Each is read off the resolved member and off none of its declarations: its optionality (every member of a `Partial<…>` is optional; `a` in `{ a?: string } & { a: string | undefined }` is required) and its type text, which is the checker's less the `undefined` that optionality itself adds. Without `exactOptionalPropertyTypes`, `a?: string` and `a?: string | undefined` are one type and both are recorded as an optional `string`; with it, the second is recorded as `string | undefined`, since it accepts a value the first does not. So two aliases that `tsc` finds assignable to each other record the same members, however each is written: `{ a: string | undefined }` and `{ a?: string } & { a: string | undefined }`, `{ a?: string }` and `Partial<{ a: string }>`, `{ a: string }` and `Partial<{ a: string }> & Required<{ a?: string }>`. An interface's field keeps the type text it has always had (`typeRef.name`), decided by the `?` of its property signature, because every baseline holds it so: `a?: string` is recorded `string`, a member inherited through `Partial<…>` and an optional method keep their `| undefined`, and `a?: string | undefined` loses its own under `exactOptionalPropertyTypes`. Where the resolved member reads otherwise, that text stands beside it as `resolvedType`, and two fields are compared by it once both snapshots record the field's optionality, that is, once both were written since. So an interface rewritten as an alias with the same members, or from `extends Partial<Base>` to its own `a?: string`, is no change, and an explicit `undefined` withdrawn from an optional member is one whichever of the two the type is. Against a snapshot that records no optionality for the field, the two are compared by `typeRef.name`, as before.

**A member that a symbol keys.** The `nodeExtractor` records a member of a class or of an interface that a symbol keys with the key in brackets: `PetPage.[Symbol.asyncIterator]` for a well-known symbol, and `Tagged.[tag]` for a `unique symbol` that the SDK declares. The name comes from the symbol of the key, not from the text of the declaration. A constant that holds `Symbol.asyncIterator`, a member that a library class declares (`class PetList extends Array<Pet>`) and a member of a mapped type get the same name as `[Symbol.asyncIterator]` written in place. The name does not change when the SDK adds a declaration before the type. A type alias does not record such a member (see "Members the fields do not list" below).

Two members of one type can come to the same name: two symbols with the name `tag` from two modules, or a symbol and the string key `'[tag]'`. Each symbol-keyed member of them then takes the text of its declaration (`[a.tag]` and `[b.tag]`). If the texts are equal too, each of these members keeps the name of the type checker, `__@tag@12`. The number in that name is not stable: a later extract can give a different number. The differ reads the two names as one member when the type has one such member for that key (see the next paragraph). With two such members for one key, it reports each as removed and as added.

A name does not say whether a symbol or a string keys the member: the string key `'[Symbol.iterator]'` has the name `[Symbol.iterator]` too. One type that has the two keys records them apart, as the paragraph above says. In two snapshots, the differ takes a symbol key and a string key with that text for one member, and it reports no change when an SDK replaces one with the other. An interface records a string key of a property signature a second time as the source writes it (`'[Symbol.iterator]'`), and that record is then reported as added.

**Snapshots with the older names.** Before, the `nodeExtractor` recorded each such member with the name of the type checker (`PetPage.__@asyncIterator@12`). For a property signature of an interface it also recorded a second symbol with the text of the source (`PetStream.[Symbol.toStringTag]`). A baseline with these names is still a correct baseline. `diffSnapshots` reads an old name as the name in brackets (`src/compat/symbol-key-names.ts`):

- The two symbols of one interface member in one snapshot are one member, when they have the same type and the same optionality.
- An old name in each snapshot with the same key on the same type is one member.
- An old name in one snapshot is the member `[Symbol.<name>]` or `[<name>]` of the same type in the other snapshot, when that snapshot has one of the two.

An old name does not tell a well-known symbol from a symbol of the SDK with the same name. When no member fits, or two members fit, the differ changes nothing and reports the old name as removed.

A name in brackets can also be a string key, so the first rule and the third rule do not apply where a snapshot shows one. A record that writes the name as a string literal shows one (`'[tag]'`, `"[tag]"`, `[ '[tag]' ]`): an interface has such a record for each string key that a property signature declares. The first rule also does not apply to two symbols with a function type: a method signature has no second symbol, so `[tag]` beside the old name can be a method with a string key.

Three shapes of an old baseline thus give a `symbol_removed` one time, for a member that the SDK still has. The first is an interface member whose text in the source is not the name in brackets (`[each]` for a constant that holds the key): its second symbol fits no member. The second is a property signature of an interface with a function type (`[Symbol.iterator]: () => Iterator<Pet>`). The third is a type with two symbol-keyed members of one key name. To get a baseline with the new names, run `oagen compat-extract` again.

**Optionality.** `optional` is what the extractor's surface states (`ApiField.optional`), and each extractor reads it from what its language writes:

| Extractor | `optional: false` when                                                                                                                                                    | No `optional` at all on                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| node      | the member has no `?` (a property or a method) and no mapped type made it optional                                                                                        | a class's properties                                                                                                               |
| python    | a model's, a dataclass's or an annotated class's field has no default; a `TypedDict` key has `Required[…]`, or has no `NotRequired[…]` and its class has no `total=False` | the keys of a class that extends a different `TypedDict` class, and of a `TypedDict` whose `total` is not a literal (`total=FLAG`) |
| php       | a promoted constructor property has no default                                                                                                                            | a class with a property declared in its body, a PHP `interface`'s methods, a resource class                                        |
| go        | the struct tag has no `omitempty` (an embedded struct is such a field)                                                                                                    | —                                                                                                                                  |
| kotlin    | the property is not nullable and has no default                                                                                                                           | —                                                                                                                                  |
| dotnet    | the property's type is not nullable (`T?`)                                                                                                                                | —                                                                                                                                  |
| rust      | the field is not an `Option<…>`                                                                                                                                           | —                                                                                                                                  |
| ios       | the property's type is not optional (`T?`)                                                                                                                                | —                                                                                                                                  |
| elixir    | the struct's `@type t` does not give the key `\| nil`                                                                                                                     | a struct with no `@type t`                                                                                                         |
| ruby      | (the surface has no fields)                                                                                                                                               | —                                                                                                                                  |

Where the surface cannot tell which fields may be left out and would only write a placeholder (`ApiInterface.fieldOptionalityUnknown`), the snapshot records no `optional` for them: a PHP property declared in the class body says nothing about the constructor. The same applies to two Python cases, which the next paragraph gives.

**A Python `TypedDict`.** A key has no default. The class tells which keys are optional ([PEP 589](https://peps.python.org/pep-0589/), [PEP 655](https://peps.python.org/pep-0655/)), and the extractor applies the rule to the class body:

- A key in `NotRequired[…]` is optional.
- A key in `Required[…]` is required.
- Each other key is optional when the class statement has `total=False`, and required if not.

```py
class Owner(TypedDict, total=False):
    name: Required[str]
    tag: str
    code: NotRequired[str]
```

```jsonc
{ "id": "iface:Owner", "kind": "alias", "extends": [] }
{ "id": "field:Owner.code", "kind": "field", "typeRef": { "name": "NotRequired[str]" }, "optional": true }
{ "id": "field:Owner.name", "kind": "field", "typeRef": { "name": "Required[str]" }, "optional": false }
{ "id": "field:Owner.tag", "kind": "field", "typeRef": { "name": "str" }, "optional": true }
```

The extractor reads the two forms where `typing` reads them: around the type of the key. It goes through `Annotated[T, …]` and `ReadOnly[T]` in each order (`Annotated[NotRequired[str], "doc"]`, `ReadOnly[NotRequired[str]]`). When a key has the two forms, `Required` gives the answer. A form below a type tells nothing about the key (`list[NotRequired[str]]`). The extractor identifies a form by the name of its declaration. Thus `typing.NotRequired`, `typing_extensions.NotRequired`, `t.NotRequired` and an import alias (`from typing import NotRequired as NR`) are the same form. The extractor reads a quoted annotation (`"NotRequired[str]"`) as its content. The type text keeps the form as the source has it, because the form tells a reader of the key that the key can be absent.

The rule applies to a root `TypedDict`: a class whose bases are `TypedDict` and, for a generic class, `Generic[…]`. The spelling of the base makes no difference (`typing.TypedDict`, an alias such as `TypedDict as TD`). The record is the same for a class with keys, with no keys and with a method. It is also the same when `hints.modelBaseClasses` lists `TypedDict`.

`Generic` is the base of `typing` only when the SDK declares no class with that name. A class of the SDK with the name `Generic` can be a `TypedDict` with keys of its own (`class Generic(TypedDict)`), and the source does not tell which of the two a base is. A class with such a base is then not a root `TypedDict`, and the first kind of class below applies to it.

The snapshot records no `optional` for the keys of two kinds of class:

- A class that extends a different `TypedDict` class (`class OwnerWithCode(Owner)`). Its body does not list the inherited keys, and its record has `extends: []`. The differ reads `extends` as a declared supertype, which is correct for a model. A type checker accepts a `TypedDict` by its keys, so `extends` would make a parameter retyped to a base class soft-risk, although a caller that passes a literal with a key of the subclass gets an error.
- A `TypedDict` whose `total` is not the literal `True` or `False` (`total=FLAG`, `**options`). The source does not tell which keys are optional.

The extractor does not read these spellings:

- the functional syntax (`Owner = TypedDict('Owner', {...})`), which records no type;
- a form or a base with a name that an assignment gives (`Opt = NotRequired`), or that an alias in a different module gives. The extractor reads such a name as it reads each other name.

**Supertypes.** `extends` is what the surface states (`ApiInterface.extends`, `ApiTypeAlias.extends`): the `extends` of a TypeScript interface, the types an intersection alias is written with, a PHP class's base, and a Python model's base once the extractor is told what a model is (`hints.modelBaseClasses`). The other surfaces read no supertype, and their types carry `extends: []`; a class (`service_accessor`) carries none.

**Members the fields do not list.** A value of a type may carry more than its named members: an index signature takes any key (`[key: string]: unknown`, what `Record<string, string>` comes to), a call or a construct signature makes the value a function. `hasUnlistedMembers` says whether the type has any of these, its own or inherited, as the surface states it (`ApiInterface.hasUnlistedMembers`, `ApiTypeAlias.hasUnlistedMembers`). The `nodeExtractor` asks the type checker and writes it on every interface and every alias with members, `true` or `false`; for an alias it is also `true` when a member was left out of the fields (one keyed by a symbol, a private member of a class an intersection takes in). The other extractors do not look and write no key. The differ reads it for one thing: a parameter retyped from one object type to another is weighed field by field only when both say `false` (see [Compatibility Policy → A parameter retyped to a type that takes every old argument](compatibility-policy.md#a-parameter-retyped-to-a-type-that-takes-every-old-argument)). A change of it is not reported.

`unlistedMembers` says what those members are, beside `hasUnlistedMembers: true`: one text per index, call and construct signature, as the type checker prints it and in the order the type has them (`[key: string]: unknown`, `(attempt: number): void`, `new (name: string): Pet`). An index signature is written with `key` for its parameter, whatever the source names it. The key is left out when one of the members has no text, which is the case of an alias with a member left out of its fields. The differ reads it for one thing as well: a type whose name stands on both sides of a retyped parameter is taken for one type only when the two snapshots record the same of it, and for a type with such members that includes these texts. Without them, `interface Options { [key: string]: string }` and the same interface over `number` are one record.

**Type parameters.** `typeParameters` names the type parameters a declaration takes, in order: `["T", "Cursor"]` for `Page<T, Cursor = string>`. The `nodeExtractor` writes it on every interface and type alias that takes some, and leaves it out of one that takes none; the other extractors write no key. A constraint and a default are not recorded. Neither changes which type an instantiation written with every argument stands for, and the checker prints every argument, so a default that changed shows in each text that used it. The order does: after `Page<T, Cursor>` becomes `Page<Cursor, T>`, the text `Page<Pet, string>` hands `Pet` to another parameter and no field of `Page` reads differently. The differ compares the list where it compares two declarations of one name, and takes a type handed type arguments in angle brackets for one type only where both snapshots name its parameters.

**Local names.** A type text says a name, and the snapshot declares only the types the SDK's entry point exports. A text may as well name what the SDK declares for itself: a type parameter of the method or of its class, an interface a module does not export, a member of a namespace. `localNames` lists those names on whatever carries the text, each with what it stands for as a text, or with `null` where no text says all of it:

```ts
interface Filter {
  species: string;
}
export declare class PetsClient<C extends string> {
  list<T extends Filter>(filter: T, cursor: C): Promise<void>;
}
```

```jsonc
{
  "id": "method:PetsClient.list",
  "kind": "callable",
  "parameters": [
    {
      "publicName": "filter",
      "type": { "name": "T" },
      "localNames": {
        "Filter": "interface Filter {\n    species: string;\n}",
        "T": "<T extends Filter>",
      },
    },
    {
      "publicName": "cursor",
      "type": { "name": "C" },
      "localNames": { "C": "class <C extends string>" },
    },
  ],
}
```

The key stands on a parameter for its type, on a `field` for its `typeRef.name` and `resolvedType`, and on a type's own symbol for its `extends`, its `unlistedMembers` and its `aliasOf`. It is left out where the texts use no such name, so a snapshot of an SDK that exports every type it names, takes no type parameter on a method or a class and has no type text the checker could not print whole has none. The `nodeExtractor` writes it; the other extractors do not look and write no key. What it lists:

| A name the text uses                                                                                                                                                | Is listed with                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a type parameter in scope where a parameter is declared: the callable's own, its class's (on a parameter only)                                                      | the whole list that declares it, as written, with the kind of declaration in front where it is not a signature's: `<T extends string, U = T>`, `class <C extends string>` |
| an interface, a type alias, an enum or a variable the snapshot does not record, at the top of a module or of a namespace                                            | its declaration, printed without comments and laid out one way (a variable's whole statement: `export const Kind = { A: 'a' } as const;`)                                 |
| a class, a namespace, a function, a declaration inside a function, an import that stands for a declaration of the SDK under another name                            | `null`                                                                                                                                                                    |
| any word of a text that is not one type: one the type checker cut short (`"a" \| "b" \| ... 34 more ... \| "z"`), a class with no name at all (`(Anonymous class)`) | `null`: what a word of such a text is, a type or a member's name, is not told apart, and the differ takes the text for no type                                            |
| a global, a type of another package, a type the snapshot records under that name, the type's own type parameter (see `typeParameters`)                              | not listed                                                                                                                                                                |

A name is listed by what the SDK's own source files declare under it, wherever they do: the type checker prints a type by its name alone (a member of a namespace without the namespace), so a name two modules each declare for themselves has both declarations for its text, sorted and one to a line. The names a listed text uses are listed beside it in turn, so that a reader can follow `<T extends Filter>` to `Filter`. A snapshot records a declaration under the name its symbol has, so `export default interface Pet` (recorded under `default`) and a namespace merged with an exported class are listed too.

The differ reads the key for three things. A name that stands on both sides of a retyped parameter and that neither snapshot declares is the SDK's own when a symbol lists it, and is then taken for one type only when both list it with the same text (see [Compatibility Policy → A parameter retyped to a type that takes every old argument](compatibility-policy.md#a-parameter-retyped-to-a-type-that-takes-every-old-argument)). And where a field that becomes optional is weighed, a name a text's carrier lists is not followed to the type the snapshot declares under that name (see "Which types callers are seen to read" below). There, the text that a parameter lists for a type parameter of its method also gives the constraint of that type parameter, and an indexed access by it (`PetEvents[K]`) is read by that constraint. A change of the key is not reported.

**The constructor of a model.** A model whose constructor the surface records (`ApiInterface.constructorParams`: the primary constructor of a Kotlin data class, the `__init__` of a Python dataclass, the memberwise `init` of a Swift struct, the `__construct` of a PHP class) has a `constructor` symbol below it, as a class has. Its `parameters` are the list in declaration order, each with its `position` and `required`. A model with an empty list has the symbol with no parameter.

```jsonc
{
  "id": "ctor:Pet",
  "kind": "constructor",
  "fqName": "Pet.constructor",
  "ownerFqName": "Pet",
  "parameters": [
    {
      "publicName": "id",
      "position": 0,
      "required": true,
      "passing": "named",
      "type": { "name": "String" },
    },
    {
      "publicName": "ownerId",
      "wireName": "owner_id",
      "position": 1,
      "required": true,
      "passing": "named",
      "type": { "name": "String" },
    },
  ],
}
```

The differ classifies a change of the list as it classifies a change of the constructor of a class: with the same categories, and with the same hints of the language policy (`constructorOrderMatters`, `constructorParameterNamesArePublicApi`).

| Change of the constructor                          | Category                                       | Severity                                                               |
| -------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------- |
| A parameter without a default is added             | `parameter_requiredness_increased`             | breaking, at each position                                             |
| A parameter with a default is added at the end     | `parameter_added_optional_terminal`            | additive                                                               |
| A parameter with a default is added before another | `parameter_added_non_terminal_optional`        | soft-risk                                                              |
| A parameter is removed                             | `parameter_removed`                            | breaking                                                               |
| A parameter has a new name at its position         | `parameter_renamed`                            | breaking where `constructorParameterNamesArePublicApi`, else soft-risk |
| A parameter loses its default                      | `parameter_requiredness_increased`             | breaking                                                               |
| A parameter gets a default                         | not reported                                   |                                                                        |
| A parameter has a new position                     | `constructor_position_changed_order_sensitive` | breaking where `constructorOrderMatters` (Python, Swift, PHP)          |
| A parameter has a new position                     | `constructor_reordered_named_friendly`         | soft-risk where it is `false` (Kotlin)                                 |

A parameter that is added or removed before another moves each later parameter, and each moved parameter has its own row.

```
[parameter_requiredness_increased] Pet.constructor — Required parameter "owner" added to "new Pet"
[constructor_reordered_named_friendly] Pet.constructor — Parameter "name" reordered on "new Pet" (named-friendly language)
```

Three rules apply to the constructor of a model only:

- **One change of a member is one report.** The constructor of a model takes the fields of the model, so one edit of the SDK changes a field and its parameter together. Where the row of the field states the same fact, the constructor adds no row. A retyped member is the `field_type_changed` of the field, which the rules for a schema fork, a rename and a declared subtype weigh. A parameter that callers must now pass is the `field_requiredness_increased` of the field, where a callable takes the model. The constructor reports the two only where the field has no such row: on a model that no callable takes, for a parameter with no field in the snapshot, and for a parameter whose field did not change. A retype is the same fact only when the parameter and the field have one type before and one type after. A Swift `init(owner: String)` can set a property `owner: Owner`; when the two are retyped in one release, the field has its row and the constructor has its own. The field of a parameter is the field of the model under the parameter's name, or under its `wireName`: the fields of a Kotlin data class have their `@JsonProperty` names. A member that is removed or renamed is two facts and two rows. The `symbol_removed` of the field is for the code that reads the model. The `parameter_removed` or `parameter_renamed` of the constructor is for the code that builds it, and the rows of the constructor state the position that each other parameter has now.
- **It is compared only where both snapshots record it.** A snapshot without the symbol does not say that the model has no constructor. The snapshot was written before the symbol existed, or the extractor could not read the constructor whole (see [Extractor Contract](../architecture/extractor-contract.md), rule 5). So the constructor of a model that one snapshot records and the other does not is neither added nor removed, and a model that is new or gone has the rows of its type and of its fields. A public constructor that an SDK takes away is thus not reported.
- **It does not make a type one that callers build.** The walk below starts from a callable and from the constructor of a class, not from the constructor of a model. A parameter that the constructor of a model newly requires is the breaking row of that constructor. The types that the fields of a model name are read as before: a field of a type that a method only returns stays one that callers only read.

**Which types callers build.** A snapshot records no direction, so the differ tells one this way: a type is one callers build when it is reachable from the type of a parameter of a callable or of the constructor of a class, through the types of its members, its supertypes and the text a type alias stands for. Each type text is read for every name it mentions (a union's members, an array's element, a generic's arguments), except the argument of `Partial<…>` and `Pick<…>`, which take the required members off it. A type that is both taken and returned counts as taken. The types are read from the baseline: the callers that exist today call its callables. Where `oagen verify` compares a baseline scoped to what the spec derives (`--scope spec-only`), which of the compared types callers build is read from the whole baseline (a method the scope leaves out still takes its options), and so is which fields the SDK already has: a field the scope leaves out of the comparison is not taken for one the candidate added. A type the scope leaves out stays outside the check, whoever takes it. An extractor that records no parameter types (Elixir's and Ruby's record each as `any` or `Object`) names no type a callable takes, so no field is reported as newly required there.

**Snapshots written before these keys.** `schemaVersion` stays `"1"`: every key above is optional, and a reader that does not know one ignores it. The differ reads each only where it is defined. A baseline without `optional` cannot show a field that became required, does not say what its types require of the callers that build them (so a schema fork or a rename of a field callers supply is not credited against it: see [Compatibility Policy → A retype of a field callers supply](compatibility-policy.md#a-retype-of-a-field-callers-supply)), and its fields are compared by `typeRef.name`, never by `resolvedType`; a baseline without `extends` credits no supertype (the candidate's own `extends` is what a retype is judged by); a type without `hasUnlistedMembers` is not weighed field by field, and one with members no field lists and no `unlistedMembers` is not taken for the same type on both sides of a retyped parameter, nor is a type handed type arguments without `typeParameters`. The same holds for `policies.parameterTypesAreStructural`: a baseline whose `policies` lack it has every retyped parameter reported as it was before the key existed. `localNames` is the one key the differ reads where a single snapshot has it: two snapshots without it take a name neither declares for one type, as before the key existed, and a name one of them lists is not one type until the other lists it with the same text. So a baseline written before the key keeps a retype over a type parameter or an unexported type `breaking` against a candidate written since, whether that name changed or not, until the baseline is extracted again. The members of a type alias are compared only when both snapshots record them: against an alias the other snapshot records by name alone, they are neither added nor removed, so a baseline written before aliases carried members reports nothing new against a candidate extracted from the same sources. The constructor of a model is compared the same way, only when both snapshots record it with its parameters. A baseline written before the symbol existed reports nothing new against a candidate extracted from the same sources, and a parameter added since is the additive `symbol_added` of its field until the baseline is extracted again.

**Which types callers may read.** The same walk, started from what the SDK hands its callers (`outputTypes` in `src/compat/type-graph.ts`): what a callable returns, the type of a class's property, and what a parameter may hand back, which is every type text met on the way from a parameter that has a function type or a signature in it (`(event: PetEvent) => void`) or a generic that is not known to only hold its argument (`Handler<PetEvent>`; known are a promise, a collection, `Partial`, `Pick`, `Omit` and the wrappers that say "or no value", each unless the SDK declares a type of that name itself), and every member no field lists (`unlistedMembers`) whose text is one of those: a call signature, not an index signature over a plain type. From a type it goes on through its members' types, the members no field lists, its supertypes and the text an alias stands for, and a part is read as a part: `Omit<Pet, 'failure'>` hands no `failure`, `Partial<Pet>` no member that is sure to be there. It also starts from every type neither walk would otherwise reach: an exported type the SDK neither takes nor hands out (a webhook's payload) is read by code the snapshot does not show, with every type it is built from. It errs on the side of "read": a type that is here may be one callers only write (a callback's result), and a type that is not here is one a callable takes and nothing reads, one callers only build. What the methods of a class take is not read, whoever takes the class: a caller that overrides one (a listener written as a subclass, a test double) is not told from one that calls it. The differ reads it for one thing: a retyped field that becomes optional keeps its downgrade only on a type callers only build (see [Compatibility Policy → A retype that also changes when the value may be absent](compatibility-policy.md#a-retype-that-also-changes-when-the-value-may-be-absent)). And for a second, asked of a member that is handed back in any part, required or not: the schema fork of a field is asked what the new type's kept fields hand a reader unless callers only build the field's type (see [Compatibility Policy → A schema fork that keeps a field under another type](compatibility-policy.md#a-schema-fork-that-keeps-a-field-under-another-type)).

**Which types callers are seen to read.** `outputTypes` errs on the side of "read", which suits a rule that withholds a downgrade. A rule that reports a break for what a reader finds needs the reader to be there, so a field that becomes optional is weighed by the same walk read the other way (`certainOutputTypes`): nothing is taken on trust.

- It starts from what a callable returns and from the type of a class's property (the client's, an error's), and from the parameters of every callable and of every constructor of a class, which callers build. A type the SDK neither takes nor hands out is not read: the snapshot shows no reader of it.
- A type text is read for the names it places, not for every name it mentions. What a value holds goes the way the value goes: a union's members, an array's and a tuple's elements, the properties of an object type written in place and its index signature, as an interface's own (`unlistedMembers`), the argument of a promise, a collection, a `Record` or a `Map`, the part `Readonly`, `Partial`, `Pick` and `Omit` take, and the result of a function type. `Pick` and `Omit` over a union are not read: they take the keys every member has, as one object type that is none of the members (`Omit<Pet | null, 'id'>` is `{}`). What a function type or a call signature takes goes the other way. So `on(handler: (event: PetEvent) => void)` hands callers a `PetEvent`, as a callback among the options a method takes and an interface with a call signature do, and `each(build: () => Pet)` hands them none.
- A generic the SDK declares is followed through its own declaration, each type parameter (`typeParameters`) standing for its argument: with `Page<T> { data: T[] }` a returned `Page<Pet>` hands callers a `Pet`, with `Sink<T> { accept: (value: T) => void }` a returned `Sink<Pet>` takes one, and with `type Handler<T> = (event: T) => void` a parameter typed `Handler<PetEvent>` hands one out. A generic that records no type parameters (a class), and any generic of a library that is not one of the above (`WritableStream<Pet>`, `AsyncGenerator<Pet>`, `Required<Pet>`), leads nowhere with its arguments.
- A member a type lists itself is that type's: `interface NamedPet extends Pet { name: string }` hands out a `name` that is there whatever `Pet` says of its own, so a supertype is read for the members its subtype does not list (TypeScript's extractor lists the inherited ones under the subtype, and that record is the one compared). For the same reason an alias that records its members is read through them and not through its text.
- A type handed out beside the other members of a union is read for what a reader can count on there. Where the reader can tell it from each of the others, it is read as if it stood alone: by a member it lists and the other has none of the name of (`'id' in value`), by a member both require with no literal in common (`kind: 'cat'` and `kind: 'dog'`), or by what the other is (a value that is no object, an array, a function, a promise or a collection, a class or an enum of the SDK). Where it cannot, a member is counted on only if the other requires one of that name with the same type text: `Pet | Partial<Pet>`, `Pet | { id?: string; name?: string }` and `Pet | Draft` with a `Draft` that declares `name?` hand out a `name` whoever reads allows to be missing already. The others are read by their members, a declared type's as the snapshot records them and an object type's as the text writes them. An intersection among the members of the union is one alternative. It has the members of all its operands. A member is required if one operand requires it, and optional only if each operand that has it lets it be left out. So `Pet | (Named & Tagged)`, with `Named { name?: string }` and `Tagged { id?: string }`, hands out a `name` that can be absent, and `Pet.name` is not counted on there. The type texts of the operands do not change whether the member is required. The member is counted on if one operand requires it and gives it the same type text as the member of `Pet`: only that operand makes the value a value of that type. An operand that lets the member be absent does not, because an optional `name?: string` is a `string` or `undefined`.
- A type handed out amid the other members of an intersection keeps a member as it declares it unless another requires one of that name: `Pet & { name: string }` hands out a `name` whatever `Pet` says, `Pet & Tagged` and `Pet & { requestId: string }` do not. The other holds the member there only as long as it requires it. This is the one thing asked of the candidate: where it lists the other type's members and has that one optional or gone, the two may be left out together, and each is reported (`Pet & Named`, with both `name`s made optional).
- From a type that stands beside or amid others, the type of a member stands with what the others give a member of that name, and the same is asked of it in turn. `Pet & { owner: { name: string } }` hands out an `owner` that is an `Owner` amid `{ name: string }`, so `Owner.name` is not counted on through it and `Owner.email` is; through `Pet | Draft`, where `Draft` holds an `OwnerDraft` under `owner` and the two are not told apart, it is an `Owner` beside an `OwnerDraft`. Where one of the others gives the member anything but a declared type or an object type written in place (a union, an array, a generic), the member is not followed. What the others give the member says more of what the member's own value holds as well (`box: { value: Owner }` amid a `box: StrongBox`, `owners: Owner[]` amid an `owners: StrongOwners`), and that is not carried there: where they give the member anything else than its own text, what its value holds is not read. The names that are the value of what an alias stands for, or of what a type extends, are the type itself and stand in the same company (`type Same = Pet`, `type MaybePet = Pet | null`). What that value holds does not: the `name` that `Pets & { name: string }` requires is the array's, and no element's of `type Pets = Pet[]`. It is read where that is all a reader finds there: beside nothing a member does not tell the type from, and amid no type with a member of the name it is held under (`type Held = { value: Owner } | null` amid a `value: StrongOwner`).
- What a member of a union holds that is no declared type itself (an array, a function, a promise, an object type written in place) is read only where it is all a reader finds there: beside values that are no objects. `Pet[] | null` hands out `Pet`s, and `Pet[] | Draft[]` elements that are either. Of several object types written in place, a member is read where the others have none of that name or give it the same type text (`{ kind: 'a'; pet: Pet } | { kind: 'b'; owner: string }`). A declared type beside an array, a function or a promise is told from it where the snapshot shows the type to be an object of named members and nothing else.
- Where one of the others does not say which members it has (a type the SDK does not declare, such as `Date`, a type parameter, a `Record`, an index signature, a type whose members the snapshot does not record whole), nothing is counted on and nothing is followed.
- A name the carrier of a text lists in `localNames` (a type parameter in scope, an interface the entry point does not export) is the SDK's own and not the type the snapshot declares under that name. It is left out; a declared type beside it stands beside a type that does not say which members it has, an intersection with it is not read, and a generic written with it among its arguments is reached without them. A callable's return and a class's property carry no `localNames`. They are read under what the callable's own parameters list, and under what the parameters of the class's other callables list of the class and of its module (everything but the type parameters each of those signatures declares for itself). So a type parameter a method declares and takes in no parameter (`make<Pet>(): Pet`) is read as the snapshot's `Pet`.
- An indexed access by a type parameter (`PetEvents[K]`) stays in a type text as it is written. The type checker resolves an access by a literal key (`PetEvents['created']` is recorded as `Pet`) and by `keyof PetEvents`, and not one by a type parameter. A caller chooses the type parameters of a callable, so the access stands for the type of each member the parameter can name, one member at a time. With `on<K extends keyof PetEvents>(event: K, listener: (payload: PetEvents[K]) => void)` and `PetEvents { created: Pet }`, the listener's text is read as `(payload: Pet) => void`, which is the text the literal key has, and by the same rules. A type with two members gives two texts. Each member is handed out alone, and not as a union of the two. An optional member is read with `| undefined`. The access is read only where the snapshot gives a definite set of members:
  - The carrier of the text lists the type parameter in `localNames` with the text of one list that a signature declares for itself (`"<K extends keyof PetEvents>"`). A return is read under the lists of the parameters of its own callable. A type parameter of a class (`"class <K extends keyof PetEvents>"`) is not chosen call by call, and is not read.
  - The constraint gives the keys: string literals (`'created' | 'removed'`), `keyof X`, or the string keys of a type (`keyof X & string`, `Extract<keyof X, string>`). A default does not limit the choice. A name alone is followed where the snapshot records an alias under it by name only (`type EventName = keyof PetEvents`, and `type Events = PetEvents` in `keyof Events`): the list is source text, and the access is the type checker's text. A name in the constraint that the carrier lists in `localNames` is the SDK's own, and is not read as the type or the alias the snapshot declares under it, nor as TypeScript's: a module's own `Extract` gives no keys.
  - The indexed type takes no type arguments, and the snapshot lists its members with their optionality: an interface, or an alias of an object type, of an intersection or of a mapped type. A literal key names a member the type lists. `keyof X` names each member of `X` and the type each index signature of `X` holds (`[key: string]: Pet`). `keyof Y` for another type names the members of `Y`, where the snapshot records all of them and `X` lists each. Under the string keys, a member is read where its name is the name of a string for sure: a name that is a number as JavaScript prints it (`404`, `-1`) or the name of a symbol is left out, since the snapshot records `'404'` and `404` under one name. For an interface, which also records a name as its source writes it, a quoted name is a string (`'404'`), and a name in brackets or in the form of a numeric literal (`[tag]`, `1e3`) is left out. An index signature is read there where its key is `string` or a template literal.
  - A member whose own `localNames` lists a name is left out.
  - A generic around the access that the type checker resolves once the key is known is read as what it comes to. The literal key records that text: `NonNullable<PetEvents['created']>` is recorded as `Pet`, where `NonNullable<PetEvents[K]>` stays as written. `NonNullable<…>` is the member's type without `null` and `undefined`, and `Exclude<…, undefined>` (or `null`, or both) is that type without the ones it names. `Awaited<…>` is the member's type with each `Promise<…>` and `PromiseLike<…>` taken for what it settles to. It is read where each other member of the union has no `then` for sure: a declared type that lists its members, an object type written in place, an array, a function, a value that is no object. These names are TypeScript's unless the snapshot declares a type under one, or a carrier lists it in `localNames`: the carrier of the text, or any other carrier of the snapshot. A return carries no list of its own, so a module's own generic of such a name that no list of the snapshot has is read as TypeScript's there.

  Any other access places no type: a constraint that gives no definite keys (`Exclude<keyof X, 'removed'>`, a conditional type, a generic alias), a type parameter that no parameter of the callable uses (`pick<K extends keyof PetEvents>(): PetEvents[K]`), a constraint that names a type parameter of a class (`class Emitter<T> { on<K extends keyof T>(…) }`, which `PetsClient extends Emitter<PetEvents>` records with the same list), an indexed type written with type arguments (`Events<Pet>[K]`), a union, a literal key on the result (`PetEvents[K]['owner']`), the same method on an interface, whose text is a generic function type, and an access inside any other generic that the type checker resolves for a literal key only (`Extract<PetEvents[K], Pet>`, `Exclude<PetEvents[K], string>`, and `Awaited<PetEvents[K]>` where a member can have a `then`: a class, an alias recorded by name only, an intersection). A baseline written before parameters carried `localNames` records no constraint, so no access is read there until the baseline is extracted again. The member that becomes optional has to be a member of the type that is handed out: `created: Pet` → `created?: Pet` on `PetEvents` itself is not reported through the access.

What this leaves out is not reported. A reader may be there all the same (code that holds a value of an exported type the SDK does not use, a class the snapshot records no type parameters for, a static method, which the `nodeExtractor` does not record, an indexed access whose members the snapshot does not show), and its change of optionality goes unreported, as every one did before the rule.

**Which of a type's members callers supply.** Of a type callers build, they supply the members the parameter takes. The argument of a `Partial<…>` or a `Pick<…>`, and of an `Omit<…>` as well, is read for the part of the type it takes: `Omit<Owner, 'ownerId'>` takes `Owner` without the members it lists, `Pick<Owner, 'name'>` only the ones it lists, and `Partial<Owner>` every member with none of them required. A field counts as one callers supply when at least one way from a parameter to its type keeps it, so `create(options: Omit<Owner, 'ownerId'>)` does not make `Owner.ownerId` a field callers pass, and `create(options: Omit<Owner, 'ownerId'>, owner: Owner)` does. A member a part leaves out is not followed to its own type (`Omit<Owner, 'address'>` does not lead to `Address`, `Pick<Owner, 'address'>` and `Partial<Owner>` do), and a supertype is taken in the part its subtype is: `Omit<Child, 'id'>` leaves out the `id` that `Child` inherits. The keys are the string literals the text spells out. Where it names them instead (`Omit<Owner, Keys>`), nothing is made up for the part: an `Omit` is read as the whole type and a `Pick` is not read, and neither is a `Pick` of an object type written in place. The three names are TypeScript's unless the snapshot declares a type under one: with `export type Partial<T> = { value: T }` in the SDK, `Partial<Owner>` is that type, read as any generic of the SDK's, and `Owner` is taken whole. A type alias that records its members is followed through the members the part keeps and not through its text a second time, so `Omit<Options, 'address'>` over `type Options = { name: string; address: Address }` does not lead to `Address`; a text with a key in brackets (`[key: string]: Address`) is still read, since that member is none the alias records under a name.

## CompatParameter

```ts
interface CompatParameter {
  publicName: string;
  wireName?: string;
  position: number;
  required: boolean;
  nullable: boolean;
  hasDefault: boolean;
  passing: CompatPassingStyle;
  type: CompatTypeRef;
  sensitivity: ParameterSensitivity;
  localNames?: Record<string, string | null>; // the names `type.name` uses that the SDK declares and the snapshot does not record
}
```

`localNames` is described under [Types and Their Members](#types-and-their-members): on a parameter it also lists the type parameters in scope where the parameter is declared.

`wireName` is written on a parameter of the constructor of a model, when the `field` symbol of the parameter has another name than `publicName` (`ApiParam.wireName`). The differ finds the field of a parameter by it: see "The constructor of a model" under [Types and Their Members](#types-and-their-members).

### Passing Styles

| Style                   | Description             | Languages                      |
| ----------------------- | ----------------------- | ------------------------------ |
| `positional`            | Position-only arguments | Go, Rust                       |
| `keyword`               | Keyword arguments       | Python, Ruby, Elixir           |
| `named`                 | Named arguments         | PHP, Kotlin, C#                |
| `keyword_or_positional` | Either style            | Python (positional-or-keyword) |
| `options_object`        | Object destructuring    | Node/TypeScript                |
| `builder`               | Builder pattern         | Java-style                     |

### Parameter Sensitivity

```ts
interface ParameterSensitivity {
  order: boolean; // Position changes are breaking
  publicName: boolean; // Name changes are breaking
  requiredness: boolean; // Requiredness changes are breaking
  type: boolean; // Type changes are breaking
}
```

## Change Categories

### Breaking

| Category                                       | Description                                                                                   |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `symbol_removed`                               | A public symbol was removed                                                                   |
| `symbol_renamed`                               | A public symbol was renamed                                                                   |
| `parameter_removed`                            | A parameter was removed                                                                       |
| `parameter_renamed`                            | A parameter was renamed                                                                       |
| `parameter_requiredness_increased`             | Optional → required                                                                           |
| `parameter_type_narrowed`                      | Parameter type changed (soft-risk when the new type takes every value of the old one)         |
| `parameter_position_changed_order_sensitive`   | Parameter moved in order-sensitive language                                                   |
| `constructor_position_changed_order_sensitive` | Constructor param moved in order-sensitive language                                           |
| `named_arg_name_removed`                       | Named argument removed                                                                        |
| `keyword_name_removed`                         | Keyword argument removed                                                                      |
| `overload_removed`                             | Method overload removed                                                                       |
| `union_wrapper_migration_without_compat_alias` | Union wrapper migration without backward compat                                               |
| `field_requiredness_increased`                 | A type callers build gained a required field, or one of its fields went optional → required   |
| `field_type_changed`                           | A field's or a property's type text changed, or a field callers read went required → optional |

`parameter_type_narrowed` is reported for any parameter whose type text changed, whichever way. It keeps its category and is downgraded to `soft-risk`, with a hint, when the new type accepts every value of the old one: see [Compatibility Policy → A parameter retyped to a type that takes every old argument](compatibility-policy.md#a-parameter-retyped-to-a-type-that-takes-every-old-argument).

`field_requiredness_increased` is the counterpart of `parameter_requiredness_increased` for the members of the types a callable takes (see [Which types callers build](#types-and-their-members)): an options object's fields are its parameters in all but name. It replaces the `symbol_added` such a field was reported as; a field is never reported as both. `new.takenBy` names the callable or constructor whose parameters lead to the type.

```
[field_requiredness_increased] UpdatePetOptions.ownerId — Required field "ownerId" added to "UpdatePetOptions", which callers of "PetsClient.update" pass in
```

A required field added to a type no callable takes, and an optional field added anywhere, stays an additive `symbol_added`. Where the snapshot records the constructor of the type (see "The constructor of a model" under [Types and Their Members](#types-and-their-members)), the constructor has its own row for the new parameter: a breaking `parameter_requiredness_increased` for a parameter without a default.

`field_type_changed` is reported for a field or a property whose type text changed, and for a field that went required → optional on a type callers read. `name: string` → `name?: string` on an interface or a type alias leaves the type text as it was (`string`) and changes the field's `optional`, and a reader gets the `string | undefined` that `name: string | undefined` or a class's `name?: string` hands it, each of which is a `field_type_changed` by its text. So the three spellings of the edit are one line in one category:

```
[field_type_changed] Pet.name — Field "name" became optional on "Pet", which callers read through "PetsClient.get": its value ("string") may now be missing
```

`old.type` and `new.type` are the texts the field is compared by, which are one text here; `old.required` is `"true"`, `new.required` is `"false"`, and `new.handedBy` names the callable or property that hands the type to callers. The line is reported

- in the languages where a field that is left out reads as a value that is not there: TypeScript and Elixir (the candidate's `source.language`). Elsewhere `optional` records a default (Python, PHP, Kotlin) or an `omitempty` tag (Go), a reader gets a value as before, and `name: str` → `name: str = "Rex"` is not reported;
- when both snapshots record the field's `optional`, `false` in the baseline and `true` in the candidate. A baseline written before the key existed says nothing, and reports nothing until it is extracted again;
- on a type the baseline shows its callers reading, in a part that keeps the field and leaves it as required as the type declares it (see [Which types callers are seen to read](#types-and-their-members)): only code written for the old SDK can stop compiling, so a type that only the candidate hands out has no reader yet;
- once: a field that is retyped as it becomes optional (`failure: ErrorBody` → `failure?: ErrorBodyWithCode`) has its `field_type_changed` already, with its two texts. That line is not downgraded to `soft-risk` as a schema fork, a rename or a declared subtype is (see [Compatibility Policy → A retype that also changes when the value may be absent](compatibility-policy.md#a-retype-that-also-changes-when-the-value-may-be-absent)).

No other change of a field's optionality is reported on a line of its own: required → optional on a type callers only build, where it takes nothing from what they pass, or on one the snapshot shows no reader of; and optional → required on a type no callable takes, where a reader of the field still finds it.

### Soft-Risk

| Category                                              | Description                                      |
| ----------------------------------------------------- | ------------------------------------------------ |
| `parameter_added_non_terminal_optional`               | Optional param added (not at end)                |
| `constructor_reordered_named_friendly`                | Constructor reordered in named-friendly language |
| `default_value_changed`                               | Default value changed                            |
| `wrapper_stricter_than_previous_sdk_but_matches_spec` | Stricter but spec-correct                        |
| `doc_surface_drift`                                   | Documentation-only drift                         |

### Additive

| Category                            | Description                 |
| ----------------------------------- | --------------------------- |
| `symbol_added`                      | New symbol added            |
| `parameter_added_optional_terminal` | Optional param added at end |
| `new_constructor_overload_added`    | New constructor overload    |
| `new_wrapper_alias_added`           | New compatibility alias     |

## Provenance Buckets

Every classified change includes a provenance field explaining the source of drift:

| Provenance                | Description                                    |
| ------------------------- | ---------------------------------------------- |
| `spec_shape_change`       | The OpenAPI spec changed shape                 |
| `spec_ordering_change`    | The spec changed property ordering             |
| `emitter_template_change` | The emitter template was modified              |
| `compat_extractor_change` | The extractor logic changed                    |
| `operation_hint_change`   | An operation hint changed                      |
| `manual_override_change`  | A manual override was applied                  |
| `normalization_change`    | Naming normalization produced different output |
| `unknown`                 | Source not determined                          |

## Extracting Snapshots

Every extractor implements `extractSnapshot()`, which returns a `CompatSnapshot` directly:

```ts
const extractor = getExtractor("node");
const snapshot: CompatSnapshot = await extractor.extractSnapshot(sdkPath);
```

This is the primary method used by `oagen compat-extract`. Internally, extractors call `extract()` to produce an `ApiSurface`, then convert it to a `CompatSnapshot` via the bridge function.

### Extractor Interface

```ts
interface Extractor {
  language: string;
  extract(sdkPath: string): Promise<ApiSurface>;
  extractSnapshot(sdkPath: string): Promise<CompatSnapshot>;
  hints: LanguageHints;
}
```

Both `extract()` and `extractSnapshot()` are available. Use `extractSnapshot()` for the compat pipeline. Use `extract()` when you need the raw `ApiSurface` for overlay or legacy workflows.

### Spec Enrichment

When `oagen compat-extract` receives `--spec`, it enriches callable symbols with spec-derived metadata:

- **`operationId`** — the operation name from the spec, matched by the class and method name `generate` writes the operation as: the mount target and resolved method name under the config's `operationHints`, `mountRules` and `operationNaming` (any casing), then the IR's operation name on the mount target, then the IR's service + operation name
- **`route`** — the HTTP method and path (e.g., `{ method: "POST", path: "/users" }`)
- **`source.specSha`** — SHA-256 of the spec file

This enrichment happens after extraction, as a post-step in the CLI. Extractors themselves don't need spec awareness.

### Bridge: ApiSurface → CompatSnapshot

The `apiSurfaceToSnapshot()` function converts an `ApiSurface` to a `CompatSnapshot`, applying language-appropriate passing styles and sensitivity flags. This is what `extractSnapshot()` uses internally. It keeps what the surface states about each type (see [Types and Their Members](#types-and-their-members)): a field's `optional`, an interface's `extends` and `hasUnlistedMembers`, a type alias's `value` as `aliasOf`, and an alias's `fields` as `field` symbols. It keeps an interface's `constructorParams` (see [Extractor Contract](../architecture/extractor-contract.md), rule 5) as the parameters of a `constructor` symbol below the model, and `compat-diff` compares them (see "The constructor of a model" under [Types and Their Members](#types-and-their-members)). The snapshot's `policies` are the language's defaults (see [Compatibility Policy → Language Policy](compatibility-policy.md#language-policy)), `parameterTypesAreStructural` among them.

```ts
import { apiSurfaceToSnapshot } from "@workos/oagen";

const surface: ApiSurface = await extractor.extract(sdkPath);
const snapshot: CompatSnapshot = apiSurfaceToSnapshot(surface);
```
