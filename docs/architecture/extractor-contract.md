# Extractor Contract

Source: `src/compat/types.ts`

## Interface

Every language extractor must implement the `Extractor` interface:

```typescript
interface Extractor {
  language: string;
  extract(sdkPath: string): Promise<ApiSurface>;
  hints: LanguageHints;
}
```

- `language` — the language identifier (e.g., `"node"`, `"ruby"`, `"python"`). Must match the emitter's `language` field.
- `extract` — analyzes a live SDK at `sdkPath` and returns its public API surface. Must be deterministic: same input produces the same output.
- `hints` — a `LanguageHints` object that tells the differ and overlay how to interpret type strings for this language. Required — every extractor must explicitly declare its conventions.

## ApiSurface

```typescript
interface ApiSurface {
  language: string;
  extractedFrom: string;
  extractedAt: string;
  classes: Record<string, ApiClass>;
  interfaces: Record<string, ApiInterface>;
  typeAliases: Record<string, ApiTypeAlias>;
  enums: Record<string, ApiEnum>;
  exports: Record<string, string[]>;
}
```

Each sub-type captures a different kind of public symbol:

| Type           | Fields                                                                                                                                                                    | What it captures                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `ApiClass`     | `name`, `sourceFile?`, `methods`, `properties`, `constructorParams`                                                                                                       | Public classes with their methods and properties                                  |
| `ApiMethod`    | `name`, `params`, `returnType`, `async`                                                                                                                                   | Method signatures (methods is `Record<string, ApiMethod[]>` to support overloads) |
| `ApiParam`     | `name`, `type`, `optional`, `wireName?`, `localNames?`                                                                                                                    | Method and constructor parameters                                                 |
| `ApiProperty`  | `name`, `type`, `readonly`                                                                                                                                                | Class properties                                                                  |
| `ApiInterface` | `name`, `sourceFile?`, `fields`, `extends`, `constructorParams?`, `fieldOptionalityUnknown?`, `hasUnlistedMembers?`, `unlistedMembers?`, `typeParameters?`, `localNames?` | Interface declarations, model classes                                             |
| `ApiField`     | `name`, `type`, `optional`, `resolvedType?`, `localNames?`                                                                                                                | Interface fields                                                                  |
| `ApiTypeAlias` | `name`, `sourceFile?`, `value`, `fields?`, `extends?`, `hasUnlistedMembers?`, `unlistedMembers?`, `typeParameters?`, `localNames?`                                        | Type alias declarations                                                           |
| `ApiEnum`      | `name`, `sourceFile?`, `members`                                                                                                                                          | Enum declarations with member values                                              |

The `exports` field maps file paths to their exported symbol names, capturing the barrel export structure.

## Rules

1. **Deterministic output** — Running the extractor twice on the same SDK must produce identical JSON. Sort keys and members consistently. A name must not hold a value that changes between two runs or with a declaration elsewhere in the SDK. The `nodeExtractor` records a member that a symbol keys as `[Symbol.asyncIterator]`, and not with the id that the type checker gives the symbol (see [Compatibility IR → Types and Their Members](../core/compatibility-ir.md#types-and-their-members)).

2. **Public surface only** — Extract only public/exported symbols. Internal implementation details, private methods, and unexported types are excluded.

3. **Preserve fidelity** — Method signatures should capture parameter names, types, and optionality as they appear in the live SDK, not as the IR would generate them.

4. **Say what the SDK declares about a type, and nothing it does not** — The compat snapshot keeps what the surface states about a type, and the differ reads them (see [Compatibility IR → Types and Their Members](../core/compatibility-ir.md#types-and-their-members)):
   - `ApiField.optional` is `false` for a field a caller that builds the type must supply, and a required field added to a type a callable takes is reported as breaking. Where the extractor cannot tell which fields may be left out, set `ApiInterface.fieldOptionalityUnknown` on the interface instead of leaving a placeholder `false` to be taken for a declaration.
   - `ApiInterface.extends` lists the supertypes the declaration names, as written; a field or return retyped to a type that names the old one there is reported as soft-risk. Leave it `[]` when the extractor reads none.
   - `ApiTypeAlias.fields` and `extends` are for an alias that names an object shape, when the extractor can resolve its members (the `nodeExtractor` does, with the type checker). Leave both out otherwise: an alias without `fields` is recorded by name, and nothing is concluded about its members.
   - `hasUnlistedMembers`, on an interface and on an alias with `fields`, says whether a value of the type may carry members `fields` does not list: an index signature (`[key: string]: unknown`), a call or a construct signature. Write `false` only when the extractor looked and the fields are all there is (the `nodeExtractor` asks the type checker); a parameter retyped between two such types is then weighed field by field where the language's parameter types are structural. Leave it out when the extractor does not look: the fields are then not taken for the whole type.
   - `unlistedMembers`, beside `hasUnlistedMembers: true`, lists those members as texts, one per index, call and construct signature in the order the type has them (`[key: string]: unknown`, `(attempt: number): void`). Write it only when the texts say every member `fields` leaves out, and print them the same way on every run (the `nodeExtractor` takes the type checker's text, with `key` for an index signature's parameter). Two declarations of one type are told alike by them; without the key a type with such members is never taken for the same type in two snapshots.
   - `typeParameters`, on an interface and on any alias, names the type parameters the declaration takes, in order, without constraint or default (`['T', 'Cursor']`). Leave it out for a type that takes none, and when the extractor does not read them: a type handed type arguments (`Page<Pet>`) is then not taken for the same type in two snapshots.
   - `localNames`, on a parameter, a field, an interface and a type alias, lists the names the carrier's type texts use that the SDK declares itself and the surface does not record under that name: a type parameter in scope where a parameter is declared (the method's, its class's), a declaration the entry point does not export. Rule 2 stands: such a type is no symbol of the surface. But its name is in a text the surface holds, and the same text may stand for another declaration in the next release. For a text that is not one type (the checker cut it short, or has no name for what it prints), list every word it writes with `null`. Give each name what it stands for as a text when one says all of it, printed the same way on every run (`"<T extends string>"`, `"class <T extends string>"`, `"interface Filter {\n    species: string;\n}"`), and `null` when none does. List every declaration the SDK has under the name, since a text says the name alone, and the names a listed text uses in turn. Two snapshots take a listed name for one type only when both give it the same text; a name with `null`, or listed in one of them alone, is not one type. Leave the key out when the extractor does not look: a name the surface does not record is then taken for one type, as a global or a type of another package is.

5. **State the constructor of a model whole, or not at all** — `ApiInterface.constructorParams` lists the parameters of the public constructor that takes the fields of a type, in declaration order. Rule 1 does not apply to it: the order is what it records. `fields` cannot give that order (its keys are sorted, and a key can be the wire name of a field), and a positional call depends on it. An emitter reads the list to keep each shipped parameter in its position when the spec adds a property, and it puts a parameter that the list does not have after the others. The compat snapshot keeps the list too, and `compat-diff` compares it.
   - `name` is the name a caller writes for the argument, without escape characters: `in` for the Kotlin parameter `` `in` ``.
   - `optional` is `true` only for a parameter with a default value. A nullable parameter without a default is not optional: a caller must pass it. A value in the declaration is not always a default. In Python, `field(repr=False)` gives a field no default. In PHP, a default before a required parameter does not let a caller leave the argument out.
   - A parameter can go over more than one line: its type after a comma or a bracket, its default value after the `=` sign. The end of a line is not the end of a parameter. `type` is the text of the type on one line: `Map<String, String>` for a type with a line break after the comma (`typeOnOneLine` in `src/compat/extractors/shared.ts`). A quoted string keeps its line breaks, because they are a part of its value. A type with a comment in it keeps its lines.
   - Read a marker by the declaration that it stands for, not by its spelling, where the language lets a file give it a second name. `CV[str]` is a class variable after `from typing import ClassVar as CV`. Leave the key out for a name that the extractor cannot follow.
   - The list is the whole constructor, or the key is absent. A list with a gap makes the reader move a shipped parameter. Leave the key out when the extractor cannot read each parameter, when the type declares no public constructor of its own, and when two declarations of the SDK have the name and their constructors differ (the surface has one record for a name; `ConstructorParamsByName` in `src/compat/extractors/shared.ts` applies this rule).
   - The compat snapshot keeps the list as the parameters of a `constructor` symbol below the model. `compat-diff` reports a parameter that is added, removed, renamed, moved or made required (see [Compatibility IR → Types and Their Members](../core/compatibility-ir.md#types-and-their-members), "The constructor of a model"). A new parameter without a default is breaking. Thus `optional` must be `true` only when a caller can leave the argument out.
   - For `compat-diff`, an absent key says that the constructor is not known. It compares the constructor of a model only when the two snapshots record it. Thus an extractor that leaves the key out for a class that it cannot read causes no false change.
   - `wireName` is the key of `fields` that holds the field of the parameter. Write it when that key is not `name`. `compat-diff` finds the field of a parameter by `wireName`, and by `name` when there is no `wireName`. It then reports one change of a member one time: a retyped field is not also a retyped parameter, when the two have the same type. Do not write `wireName` for a parameter that `fields` does not hold.

   | Extractor | The key of `fields` for a parameter                                                      | `wireName`                                                                               |
   | --------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
   | Kotlin    | The `@JsonProperty` name of the property (`owner_id`), or the property name without one  | Written when the `@JsonProperty` name is not the property name: `owner_id` for `ownerId` |
   | Python    | The name of the dataclass field, which is the name of the parameter                      | Not written                                                                              |
   | Swift     | The name of the property. The recorded `init` takes only parameters with a property name | Not written                                                                              |
   | PHP       | The name of the promoted property, which is the name of the parameter                    | Not written. A parameter that is not a public promoted property has no field             |

   | Extractor | The constructor it records                                                                                                                                                                                                                                                 | It leaves the key out when                                                                                                                                                                                                                                                                   |
   | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Kotlin    | The primary constructor of a `data class`. The list has a parameter whose type has a comma or whose name is in backticks; `fields` does not, as before. Such a parameter has no `wireName`                                                                                 | The pattern matcher did not read each parameter (a function type, a lambda with commas, a parenthesis in a string, an `=` sign in an annotation of a type), or two data classes have the name and different constructors                                                                     |
   | Python    | The `__init__` that `dataclasses.dataclass` writes: the annotated fields of the class body. A class variable (`ClassVar`) is not in the list, an `InitVar` is. A field is optional when it has a plain value, or when `field(...)` gives it `default` or `default_factory` | The class has a base, a metaclass, a second decorator, or its own `__init__` or `__new__`; the decorator or a `field(...)` sets `init` or `kw_only`; the body has a `KW_ONLY` marker; the extractor cannot follow a name or read a value that decides (see below); two classes have the name |
   | Swift     | The one public `init` of a model struct whose parameters are all properties of the struct                                                                                                                                                                                  | A public `init` of the struct has a parameter that was not read (a closure type, a name in backticks); no public `init`, or more than one, takes only properties; two declarations have the name                                                                                             |
   | PHP       | The public `__construct` of a class with promoted properties: each promoted property and each plain parameter. A default before a required parameter is not optional                                                                                                       | The class declares no public constructor (it can inherit one); a parameter is variadic; two classes have the name                                                                                                                                                                            |

   The other extractors do not write the key.

   The Python extractor decides as Python does: by the object that a name stands for, and by the arguments of `field(...)` (`src/compat/extractors/python-dataclass.ts`). It answers only from what it knows for sure:
   - `dataclass`, `field`, `ClassVar`, `KW_ONLY` and `MISSING` count under each name that the module gives them: an import alias (`ClassVar as CV`), a dotted name (`typing.ClassVar`, `dc.field`), a second name (`CV = ClassVar`).
   - `field()` and `field(repr=False)` give a field no default, and so does `field(default=MISSING)`. A value that is no `field(...)` call is a default only when it is a plain value for sure: a literal, a class, a function, a name that stands for one of these. A call of a function gives no answer (it can return `field(...)`), and neither does the attribute of a class (`Status.ACTIVE`).
   - A name that decides must be one that the extractor can follow. It leaves the key out for a name with two bindings, for a name that a block (`if TYPE_CHECKING:`) or a statement after the class binds to a special form, for the attribute of a class, and for a module with a `from module import *`.
   - A name of another module is an ordinary name when that module is a file of the SDK that the extractor read, and no module of the SDK gives the name to a special form or to a value that is not plain (`src/compat/extractors/python-sdk-names.ts`). A short list of modules of the standard library (`datetime`, `enum`, `uuid`) has no special form. A name of each other module gives no answer.
   - The annotation of a field is a name, `Name[...]`, `None` or a union of these. Python reads a quoted annotation, and each annotation after `from __future__ import annotations`, from its text. The extractor leaves the key out for `ClassVar` in each position but the first one: the two readings differ for a quoted `ClassVar` and for `ClassVar` in a union, and Python does not take `ClassVar` in `Annotated[...]` for a class variable today. It also leaves the key out when the class body binds the first name of an annotation, for example a field `list` with a default and a later `list[str]`.
   - The extractor takes the bindings of a module from its statements. It does not follow code that binds a name in another way: `globals()`, `setattr` on a module, `exec`.

6. **Handle missing infrastructure gracefully** — If the language's type system files are missing (e.g., no `tsconfig.json`, no `.pyi` stubs), throw a descriptive error rather than returning an empty surface.

## Language Hints

Every extractor must provide a `hints: LanguageHints` object that tells the differ and overlay how to interpret language-specific type strings. The `LanguageHints` interface includes:

| Method/Property                     | Purpose                                                          | Node example                                     | Go example                           |
| ----------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------ |
| `stripNullable(type)`               | Strip nullable wrapper                                           | `"string \| null"` → `"string"`                  | `"*Organization"` → `"Organization"` |
| `isNullableOnlyDifference(a, b)`    | True if a and b differ only by nullability                       | `"string"` vs `"string \| null"` → true          |                                      |
| `isUnionReorder(a, b)`              | True if one type: same union members in different order (below)  | `"a" \| "b"` vs `"b" \| "a"` → true              | Always false (Go has no unions)      |
| `isGenericTypeParam(type)`          | True if type is an unresolvable generic param                    | `"T"`, `"TCustomAttributes"` → true              |                                      |
| `isExtractionArtifact(type)`        | True if type is an extraction artifact                           | `"any"` → true                                   | `"interface{}"` → true               |
| `tolerateCategoryMismatch`          | Allow type alias ↔ interface/class mismatch                      | `true` (TS allows both forms)                    | `false`                              |
| `extractReturnTypeName(returnType)` | Extract innermost type from return type                          | `"Promise<Organization>"` → `"Organization"`     |                                      |
| `extractParamTypeName(paramType)`   | Extract type from param (null for primitives)                    | `"string"` → null                                |                                      |
| `propertyMatchesClass(prop, class)` | True if property maps to class name                              | camelCase: `"organizations"` → `"Organizations"` |                                      |
| `derivedModelNames(modelName)`      | Additional names a model produces                                | `["FooResponse", "SerializedFoo"]`               | `["FooResponse"]`                    |
| `isTypeEquivalent?(a, b, surface)`  | True if types are semantically equivalent                        | Named enum vs inline union of literals           |                                      |
| `isSignatureEquivalent?(a, b, s)`   | True if signatures are equivalent despite structural differences | Unpacked params vs dict payload                  |                                      |
| `modelBaseClasses?`                 | Base class names indicating a data model                         | `["BaseModel"]` (Python/Pydantic)                | —                                    |
| `exceptionBaseClasses?`             | Base class names indicating an exception                         | `["Exception"]`                                  | —                                    |
| `listResourcePatterns?`             | Type names for list/paginated wrappers                           | `["ListResource"]`                               | —                                    |

`isUnionReorder` tells the surface differ (`diffSurfaces`) that two texts that differ are one type, and it then counts the field or the alias as preserved. The Python hint answers with the canonical text the classifier compares two annotations by (`canonicalizePythonType` in `src/compat/classify.ts`), so for a field and an alias `diffSurfaces` and `compat-diff` give one answer. A method's parameters and return type and a class's property are still compared by their texts, and `isNullableOnlyDifference` compares the two texts without `None` as they are written. It is true for a union in another order at any depth (`list[str | int]` and `list[int | str]`), for a member that is written twice (`str | int | str` and `int | str`), and for two spellings the classifier reads as one type (`Optional[str]` and `None | str`, `List[str]` and `list[str]`). It is false for two types, however alike the two texts are: `Union[Tuple[A, B], Tuple[C, D]]` and `Union[Tuple[A, D], Tuple[C, B]]`.

Use `resolveHints({...overrides})` to start from Node defaults and override only the methods that differ for your language:

```typescript
import { resolveHints } from "@workos/oagen";

const goHints = resolveHints({
  stripNullable: (type) => (type.startsWith("*") ? type.slice(1) : null),
  isExtractionArtifact: (type) => type === "interface{}",
  tolerateCategoryMismatch: false,
  derivedModelNames: (name) => [`${name}Response`],
});
```

## Registration

Extractors are registered via `oagen.config.ts` in the consumer project. The CLI loads the config at startup and registers all extractors automatically before any command runs.

```typescript
// oagen.config.ts (consumer project)
import { acmeEmittersPlugin } from "@acme/oagen-emitters";
import type { OagenConfig } from "@workos/oagen";

const config: OagenConfig = {
  ...acmeEmittersPlugin, // includes all extractors
  // spec interpretation policy...
};
export default config;
```

Under the hood, the config loader calls `registerExtractor()` for each entry, populating a Map-based registry (`src/compat/extractor-registry.ts`):

```typescript
registerExtractor(extractor: Extractor): void
getExtractor(language: string): Extractor
```

## File Structure: Parser vs Surface

Extractors use tree-sitter for source parsing (except Node, which uses the TypeScript compiler API). The internal file layout depends on the complexity of getting from parsed AST nodes to `ApiSurface` types. There are two reasons a language needs a separate `*-surface.ts` file:

1. **Structural joining** — the language separates type definitions from method implementations (e.g., Go receiver functions, Rust impl blocks), so parsed symbols must be joined before they can become `ApiClass` etc.
2. **Classification** — the language co-locates methods inside classes, but deciding _which_ API surface type a class maps to requires non-trivial heuristics (e.g., PHP resource classes → `ApiInterface`, Python Protocols → `ApiClass`).

### Parser only

When the AST co-locates methods/properties inside their owning declaration **and** the mapping to API surface types is straightforward enough to handle inline.

- **Ruby**: `class Foo` contains `def bar` and `attr_accessor :baz` as direct children. The parser has separate functions (`extractClasses`, `extractServiceModules`, `extractEnumModules`) that each return the appropriate `Api*` type directly.
- **Node**: The TypeScript compiler API resolves classes with their members in one pass.

### Parser + Surface (structural joining)

When the language separates type definitions from method implementations. The parser extracts raw symbols (structs, functions, consts) independently, then a surface builder joins them by matching receivers to types, consts to type declarations, etc.

- **Go**: `type Foo struct` and `func (f *Foo) Bar()` are separate top-level declarations. The parser extracts `GoStruct[]` and `GoFunc[]`; the surface builder matches functions to structs by receiver type to produce `ApiClass`.
- **Rust**: `pub struct Foo` and `impl Foo { pub fn bar() }` are separate items. The parser extracts `RustStruct[]` and `RustFunc[]`; the surface builder matches impl methods to structs.

### Parser + Surface (classification)

When the AST co-locates methods inside classes (like Ruby), but the classification logic — deciding whether a parsed class becomes an `ApiClass`, `ApiInterface`, or `ApiEnum` — is complex enough to warrant its own file.

- **PHP**: The parser returns `PhpClass[]` with methods, properties, and constants already attached. The surface builder classifies each class: resource classes (extends configured model base class via `hints.modelBaseClasses`) → `ApiInterface`, const-only classes → `ApiEnum`, PHP interface declarations → `ApiInterface`, service/exception classes → `ApiClass`.
- **Python**: The parser returns `PythonClass[]`, `PythonTypeAlias[]`, and `__all__` exports. The surface builder classifies: `Protocol` subclasses → `ApiClass`, model base class subclasses (configured via `hints.modelBaseClasses`, e.g., `BaseModel` for Pydantic) → `ApiInterface`, `TypedDict` subclasses → `ApiInterface` (`NotRequired[...]`, `Required[...]` and the `total` of the class give the optionality of each key; a class that extends a different `TypedDict` class keeps the unknown mark, see [Compatibility IR → Types and Their Members](../core/compatibility-ir.md#types-and-their-members)), `Literal[...]` type aliases → `ApiEnum`, exception subclasses → `ApiClass`. Transitive base class resolution is needed (a class inheriting from another model class is also a model, and a class inheriting from a `TypedDict` is one).

| Language | Files                                                  | Why                                                                                                                                                               |
| -------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node     | `node.ts` + `node-program.ts`                          | TS compiler API resolves everything in one pass — `node-program.ts` gives each program the parsed library files of an earlier program                             |
| Ruby     | `ruby.ts` + `ruby-parser.ts`                           | AST co-locates methods in classes/modules — classification handled inline by separate extract functions                                                           |
| Go       | `go.ts` + `go-parser.ts` + `go-surface.ts`             | Structs and methods are separate declarations — surface builder joins by receiver type and qualifies duplicate names across packages                              |
| Rust     | `rust.ts` + `rust-parser.ts` + `rust-surface.ts`       | Structs and impl blocks are separate items — surface builder joins by impl target type                                                                            |
| PHP      | `php.ts` + `php-parser.ts` + `php-surface.ts`          | Methods co-located in classes, but classification (resource vs enum vs service vs interface) requires heuristics                                                  |
| Python   | `python.ts` + `python-parser.ts` + `python-surface.ts` | Methods co-located in classes, but classification (Protocol vs BaseModel vs TypedDict vs Literal vs exception) requires heuristics and transitive base resolution |

The `*-parser.ts` file handles tree-sitter AST traversal and returns language-specific intermediate types (`GoStruct`, `PhpClass`, `PythonClass`, etc.). The `*-surface.ts` file transforms those into `ApiSurface` types (`ApiClass`, `ApiInterface`, etc.) — either by structural joining or classification. The `*.ts` orchestrator file owns the `Extractor` constant, `LanguageHints`, file walking, and the `extract()` method.

All tree-sitter parsers use `safeParse()` from `src/utils/tree-sitter.ts` to handle files larger than 32KB (works around a buffer size limit in tree-sitter 0.21.x's native binding).

## Language-Specific Strategies

### Node (reference implementation)

- Uses the TypeScript compiler API (`typescript` package) to load and analyze the SDK
- Reads `tsconfig.json` to discover source files
- Resolves the entry point from `package.json` `main`/`types` fields
- Extracts classes, interfaces, type aliases, and enums from exported declarations
- Keeps the parsed TypeScript library files (`lib.*.d.ts`) for the next extract of the same process. A small, fixed number of option sets keep their files (`SHARED_LIBRARY_KEY_LIMIT`). It reads each file of the SDK from disk for each extract.
- Files: `src/compat/extractors/node.ts`, `node-program.ts`

### Ruby

- Uses tree-sitter-ruby to parse `.rb` files under `lib/`
- Extracts classes (with `attr_accessor`/`attr_reader` properties and methods), service modules (modules with `class << self`), and enum-like modules (modules with string constants)
- Respects `private`/`protected`/`public` visibility markers
- Files: `src/compat/extractors/ruby.ts`, `ruby-parser.ts`

### Go

- Uses tree-sitter-go to parse `.go` files (excluding `_test.go`, `vendor/`, `internal/`)
- Extracts structs (with JSON struct tags), functions/methods (matching receivers to structs), const blocks (enum patterns), and type aliases
- Package-qualifies duplicate names (e.g., `organizations.Client` vs `sso.Client`)
- Filters `context.Context` params (infrastructure, not API surface)
- Files: `src/compat/extractors/go.ts`, `go-parser.ts`, `go-surface.ts`

### Rust

- Uses tree-sitter-rust to parse `.rs` files under `src/` (excluding `target/`)
- Extracts pub structs (with serde rename attributes), pub enums (with serde variant renames), impl block methods, pub traits, and type aliases
- Maps `Option<T>` to optional, unwraps `Result<T, E>` return types
- Matches impl blocks to struct definitions to distinguish `ApiClass` (has methods) from `ApiInterface` (data only)
- Files: `src/compat/extractors/rust.ts`, `rust-parser.ts`, `rust-surface.ts`

### PHP

- Uses tree-sitter-php to parse `.php` files under `lib/` (fallback to `src/`), excluding `vendor/`, `tests/`
- Parser extracts classes and interfaces with methods, properties, constants, and `RESOURCE_ATTRIBUTES` arrays
- Surface builder classifies: resource classes (extends configured model base class with `RESOURCE_ATTRIBUTES`) → `ApiInterface`, const-only classes → `ApiEnum`, PHP `interface` declarations → `ApiInterface`, service/exception classes → `ApiClass`
- Reads both native type hints and PHPDoc `@param`/`@return` annotations for type information
- Files: `src/compat/extractors/php.ts`, `php-parser.ts`, `php-surface.ts`

### Python

- Uses tree-sitter-python to parse `.py` files, finding the source root via `src/` or top-level package directories (looks for `__init__.py`)
- Parser extracts classes (with fields, methods, decorators, base classes), module-level type aliases, and `__all__` exports
- Surface builder classifies: `Protocol` subclasses → `ApiClass` (canonical service), model base class subclasses (configured via `hints.modelBaseClasses`, e.g., `BaseModel` for Pydantic) → `ApiInterface`, `TypedDict` subclasses → `ApiInterface`, `Literal[...]` type aliases → `ApiEnum`, exception subclasses → `ApiClass`. Uses transitive base resolution for model, `TypedDict` and exception detection.
- Skips private modules (`_*.py` except `__init__.py`), test files, and `__pycache__`
- Files: `src/compat/extractors/python.ts`, `python-parser.ts`, `python-surface.ts`

## Building a New Extractor

1. Create the extractor in `src/compat/extractors/{language}.ts` in oagen core
2. Implement the `Extractor` interface — export a named constant (e.g., `export const rubyExtractor: Extractor = { ... }`)
3. Provide `hints` as a `LanguageHints` object. Every extractor must have hints — the differ and overlay delegate all language-specific logic through them.
4. Split into `{language}-parser.ts` and `{language}-surface.ts` if either: (a) the language separates type definitions from method implementations (structural joining needed), or (b) the classification logic for mapping parsed types to `ApiClass`/`ApiInterface`/`ApiEnum` is non-trivial. If the AST co-locates symbols and classification is straightforward, a single `{language}-parser.ts` returning `ApiClass[]` directly is sufficient.
5. Use `safeParse()` from `src/utils/tree-sitter.ts` instead of calling `parser.parse()` directly.
6. Export from `src/index.ts` and include in the plugin bundle
7. The consumer project's `oagen.config.ts` picks it up through the plugin bundle
8. Add tests in `test/compat/extractors/{language}.test.ts`
9. Create a fixture SDK in `test/fixtures/sample-sdk-{language}/` with known classes, methods, and exports
10. Verify deterministic output: extracting twice produces identical JSON

Use `/generate-extractor <language>` for a guided workflow.

## Existing Extractors

| Language | Files                                                |
| -------- | ---------------------------------------------------- |
| Node     | `node.ts`, `node-program.ts`                         |
| Ruby     | `ruby.ts`, `ruby-parser.ts`                          |
| Go       | `go.ts`, `go-parser.ts`, `go-surface.ts`             |
| Rust     | `rust.ts`, `rust-parser.ts`, `rust-surface.ts`       |
| PHP      | `php.ts`, `php-parser.ts`, `php-surface.ts`          |
| Python   | `python.ts`, `python-parser.ts`, `python-surface.ts` |
| Kotlin   | `kotlin.ts`, `kotlin-parser.ts`, `kotlin-surface.ts` |
| .NET     | `dotnet.ts`, `dotnet-parser.ts`, `dotnet-surface.ts` |
| Elixir   | `elixir.ts`, `elixir-parser.ts`, `elixir-surface.ts` |
