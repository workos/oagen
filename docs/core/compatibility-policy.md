# Compatibility Policy

Human-authored compatibility policy lives in the `compat` section of `oagen.config.ts`. This is the single place for fail thresholds, language overrides, and intentional break approvals.

## Config Schema

```ts
export default {
  compat: {
    failOn: "breaking",
    reportPath: "compat-report.json",
    explain: true,
    baselinePath: "sdk-surface.json",
    languagePolicy: {
      php: {
        // optional sparse overrides
      },
    },
    allow: [
      // intentional break approvals
    ],
  },
};
```

### Fields

| Field            | Type                                             | Default      | Description                                |
| ---------------- | ------------------------------------------------ | ------------ | ------------------------------------------ |
| `failOn`         | `'none' \| 'breaking' \| 'soft-risk'`            | `'breaking'` | Severity threshold for `verify` failure    |
| `reportPath`     | `string`                                         | —            | Path to write machine-readable JSON report |
| `explain`        | `boolean`                                        | `false`      | Include provenance explanations in output  |
| `baselinePath`   | `string`                                         | —            | Baseline API surface of the compat step    |
| `languagePolicy` | `Record<LanguageId, Partial<CompatPolicyHints>>` | —            | Per-language policy overrides              |
| `allow`          | `CompatApproval[]`                               | —            | Intentional break approvals                |

## Language Policy

Language policy determines which aspects of the public API are breaking. Built-in defaults capture language semantics:

| Language | Caller Uses Param Names | Constructor Order | Param Names Public | Overloads Public | Arity Public | Param Types Structural |
| -------- | ----------------------- | ----------------- | ------------------ | ---------------- | ------------ | ---------------------- |
| PHP      | yes                     | yes               | yes                | no               | no           | no                     |
| Python   | yes                     | yes               | yes                | no               | no           | no                     |
| Ruby     | yes                     | yes               | yes                | no               | no           | no                     |
| Go       | no                      | yes               | no                 | no               | yes          | no                     |
| Kotlin   | yes                     | no                | yes                | yes              | no           | no                     |
| .NET     | yes                     | no                | yes                | yes              | no           | no                     |
| Elixir   | yes                     | no                | yes                | no               | yes          | no                     |
| Rust     | no                      | yes               | no                 | no               | yes          | no                     |
| Node     | no                      | no                | no                 | no               | no           | yes                    |

`parameterTypesAreStructural` says how a value is accepted for a parameter: by its shape (TypeScript takes any value with the members the type asks for, written in place as an object literal if the caller likes) or by the type it was declared as (a class). It decides which rule finds a retyped parameter to still take every argument callers pass; see [A parameter retyped to a type that takes every old argument](#a-parameter-retyped-to-a-type-that-takes-every-old-argument). Unlike the other hints it may be absent: a snapshot written before the key existed does not carry it in its `policies`, and a policy that does not state it asks neither rule.

### Overriding Language Defaults

Use `languagePolicy` only when a specific SDK intentionally diverges from language norms:

```ts
compat: {
  languagePolicy: {
    node: {
      // This Node SDK uses positional args, not options objects
      methodParameterNamesArePublicApi: true,
      // Its options are classes callers construct, not object literals
      parameterTypesAreStructural: false,
    },
  },
}
```

Setting `parameterTypesAreStructural` to `true` for another language asks the shape rule of that language's type texts in place of the declared one: a union written with `|` is read (`string|int`), and two object types are compared field by field only where the extractor says the fields are all a value may carry (`hasUnlistedMembers`), which the `nodeExtractor` alone does. For the same reason a class or a model whose name stands on both sides (`Options` → `Options|null`) is not taken for one type there, and such a retype stays `breaking`.

`oagen verify` reads the entry of the language of the run (`--lang`) and merges it over the built-in default of that language. The compat step classifies each change with the result, in its first check and in each check of the retry. A hint that the entry does not give keeps its default, and `verify` does not read the entry of another language. When the run has an entry, the step prints it before its other lines:

```
$ oagen verify --lang node --output ./sdk --spec openapi.yml --api-surface baseline.json
Language policy of node (from compat.languagePolicy): methodParameterNamesArePublicApi: true
(scoped to spec: 6/6 baseline symbols in scope)
compat: 83% (5/6 symbols preserved)
  [parameter_renamed] breaking: Pets.list_pets — Parameter "max" renamed to "limit" on "Pets.list_pets"
```

Without the entry, the same change is `soft-risk` in Node. In PHP it is `breaking` by default, and `php: { methodParameterNamesArePublicApi: false }` makes it `soft-risk`.

Four hints change a result of `verify`: `methodParameterNamesArePublicApi`, `parameterTypesAreStructural`, `constructorOrderMatters` and `constructorParameterNamesArePublicApi`. The two constructor hints apply to the parameters of a constructor. `verify` compares the constructor of a model where the API surface records it (`ApiInterface.constructorParams`: the Kotlin, Python, Swift and PHP extractors write it), so the two hints change a result there: see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members), "The constructor of a model". `verify` reads each class of an API surface as a service class, and it does not compare the constructor of a service class. The classifier does not read `callerUsesParamNames`, `overloadsArePublicApi` and `arityIsPublicApi`. An override of one of these three hints is valid, and it changes no result of `verify`.

An entry that `verify` cannot read as it is written stops the run with exit code 1, before the first compat check. Without the check, the override does not apply, and the compat step is weaker with no message:

- a key that is not one of the ten built-in languages: `ConfigError: compat.languagePolicy: unknown language "nodejs". The languages are "php", "python", "ruby", "go", "kotlin", "dotnet", "elixir", "rust", "ios", "node".` A language of a plugin has no built-in default, so it has no entry;
- a hint that the policy does not have: `ConfigError: compat.languagePolicy.node: unknown key "methodParamNamesArePublicApi". The keys are …`;
- a hint that is not `true` or `false`: `ConfigError: compat.languagePolicy.node.methodParameterNamesArePublicApi: must be true or false`. The string `'false'` is not `false`;
- an entry, or the key itself, that is not an object: `ConfigError: compat.languagePolicy.node: not an object`.

`verify` checks the entry of each language, not only the entry of the run. `oagen compat-extract` and `oagen compat-diff` do not read `compat.languagePolicy`: a compat snapshot holds the built-in policy of its language.

## Approvals

Approvals are concept-first: one approval covers one conceptual change across affected languages.

These approvals are for the SDK surface. For spec comparisons, `oagen diff` reads HTTP approvals from `diff.allow` and `oagen diff --sdk` reads SDK approvals from `diff.sdkAllow`. See [Approvals](../cli.md#approvals) in the CLI reference.

### Schema

```ts
interface CompatApproval {
  symbol: string; // Fully-qualified symbol
  category: string; // Change category (e.g., 'parameter_renamed')
  appliesTo?: string[]; // Language IDs, or omit for all
  match?: {
    // Optional narrowing
    parameter?: string;
    member?: string;
    oldName?: string;
    newName?: string;
  };
  allowedReleaseLevel?: "major" | "minor" | "patch";
  reason: string; // Required explanation
  issue?: string; // Issue tracker reference
  expiresAfterVersion?: string;
  approved?: boolean; // Whether this approval is active (default: true)
}
```

### The `approved` Field

Approvals default to active. Set `approved: false` to deactivate an approval without removing it from the config — useful for temporarily disabling an approval or keeping a record of past approvals.

```ts
{
  symbol: 'Authorization.check',
  category: 'parameter_renamed',
  reason: 'Intentional rename for v3',
  issue: 'SDK-1234',
  approved: false, // deactivated — this break is no longer approved
}
```

When `approved` is `false`, the matching engine skips the approval entirely. When `approved` is `true` or omitted, the approval is active.

### Example

```ts
compat: {
  allow: [
    {
      symbol: 'Acme\\Service\\Users::createUser',
      category: 'parameter_removed',
      match: { parameter: 'passwordHashType' },
      appliesTo: ['php', 'python', 'kotlin', 'dotnet'],
      allowedReleaseLevel: 'major',
      reason: 'Intentional wrapper-object migration',
      issue: 'SDK-1234',
      expiresAfterVersion: '6.0.0',
    },
  ],
}
```

### Matching Rules

Approvals must be narrow:

**Good:**

- One symbol, one category, one conceptual change
- Optionally one parameter/member
- Optionally a bounded set of affected languages

**Bad (rejected by validation):**

- Wildcard symbols (`*`, `Authorization.*`)
- Empty reason
- Missing symbol or category

`oagen verify` validates each approval before its first compat check. An approval of the second list stops the run with exit code 1, and the error names the entry: `ConfigError: compat.allow[0]: Approval must include a reason`.

An approval that the matcher cannot read as it is written stops the run too. The matcher reads a key only with its name and its type, so each of these approvals matches more changes than the config says:

- a key with a wrong type: `approved: 'false'`, `appliesTo: 'node'`;
- a key that the schema does not have: `appliesto: ['php']`, `match: { paramter: 'id' }`;
- a `match` value that is not a string with text: `match: { parameter: false }`, `match: { oldName: '' }`.

`verify` does not read `allowedReleaseLevel` and `expiresAfterVersion`. An approval applies until the config removes it or sets `approved: false`.

One approval covers one change. The removal of a type gives one `symbol_removed` change for the type and one for each of its members (`Pet`, `Pet.id`), and each of them needs an approval.

### Anti-patterns

| Pattern                            | Problem                            |
| ---------------------------------- | ---------------------------------- |
| Approve all breaks in one language | Too broad — masks real regressions |
| Approve all parameter changes      | Hides future unintentional breaks  |
| No reason field                    | No audit trail                     |
| No issue reference                 | Can't trace back to decisions      |

## Severity Determination

The default severity for a category comes from the classification engine. Language policy can modify this:

1. A `parameter_renamed` change is `breaking` by default
2. If the language policy says `methodParameterNamesArePublicApi: false` (e.g., Go), the classifier can downgrade to `soft-risk`
3. Approvals can further suppress changes from the failure threshold

## Fail Threshold

The `failOn` level determines which unapproved changes cause `oagen verify` to fail:

| Level       | Fails on                                 |
| ----------- | ---------------------------------------- |
| `none`      | Never fails for compat                   |
| `breaking`  | Unapproved breaking changes              |
| `soft-risk` | Unapproved breaking OR soft-risk changes |

`--compat-fail-on` comes before `failOn`, and `breaking` is the level without the two. When a change fails the run, the compat step of `oagen verify` exits with code 1. The retry of `verify` starts only then. See [Failure Thresholds](verify-compat.md#failure-thresholds) for the rule, the output and the retry.

## Remediation Hints

Some changes have a recognized upstream root cause that the spec author can fix. When the differ detects one, it attaches a `remediation` string to the classified change. The hint surfaces in both the machine-readable report (`CompatReportChange.remediation`) and the human-readable summary (printed as `hint: ...` underneath the change).

The hint is advisory: it tells the spec author how to make the change non-breaking. It never changes a change's category; where a pattern also changes the severity, the pattern says so below.

### Detected patterns

| Pattern                     | Trigger                                                                                                                                                                                                                                                                                                                                                                                                                                           | Hint                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Schema fork**             | A `return_type_changed` or `field_type_changed` where the new type was newly added in the candidate snapshot _and_ its field set is a non-strict superset of the prior type's field set _and_ the value may be absent exactly where it could before _and_, on a field callers supply, the new type takes what they supply for the old one _and_, on a value something reads, each field the new type keeps has a type the old field's type takes. | "Schema `NewType` looks like `OldType` with additional fields. Consider adding the new fields to `OldType` instead of forking a new schema." Forking forces a breaking type-name change in typed SDKs; extending the existing schema is additive. |
| **Declared subtype**        | A `return_type_changed` or `field_type_changed` where the candidate declares that the new type extends the old one, directly or through the types it extends _and_, on a field callers supply, the new type takes what they supply for the old one.                                                                                                                                                                                               | "Field type swap from `OldType` to `NewType` narrows to a declared subtype." Code that reads the value continues to work; only code that produces one has to supply the new type.                                                                 |
| **Accepted parameter type** | A `parameter_type_narrowed` where the new type accepts every value of the old one: by its members where the language's parameter types are structural, by a declared supertype elsewhere.                                                                                                                                                                                                                                                         | "Parameter type swap from `OldType` to `NewType` accepts every argument callers pass today." Call sites continue to compile; only code that names the old type explicitly may want the new one.                                                   |

A schema fork is reported as `soft-risk`, not `breaking`: the new type has every field a caller read on the old one, so only an explicit annotation with the old type's name has to move. A retype to a type that already existed, or to one that drops a field, stays `breaking` and gets no hint, unless the new type is a declared subtype of the old one. So does a retype that also changes when the value may be absent (`ErrorBody` → `ErrorBodyWithCode | undefined`), which no rule here downgrades: see [A retype that also changes when the value may be absent](#a-retype-that-also-changes-when-the-value-may-be-absent). And so does the retype of a field callers supply to a type that asks more of them than the old one did (`CreatePetOptions.owner: Owner` → an `OwnerWithCode` with a required `code`): the new type having every field of the old one says what a reader finds, not what a writer has to give. See [A retype of a field callers supply](#a-retype-of-a-field-callers-supply). And so does a fork to a type that keeps a field under a type the old field's type does not take (`name: string` kept as `name: string | number`): the field is still there, and the code that reads it no longer compiles. See [A schema fork that keeps a field under another type](#a-schema-fork-that-keeps-a-field-under-another-type).

A retype to a declared subtype is `soft-risk` as well, whether or not the new type is new: `DetailedErrorBody extends ErrorBody` says every `DetailedErrorBody` is an `ErrorBody`. The declaration is read from the candidate snapshot's `extends` (see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)), by name: an interface's `extends`, the types an intersection alias is written with, a model class's base. Two types with the same fields are not related by it, and neither is a type that extends an instantiation (`extends Partial<ErrorBody>`, `extends Box<ErrorBody>`). The retype has to narrow the type and do nothing else: the two type texts are one text with the name swapped (`ErrorBody[] | undefined` → `DetailedErrorBody[] | undefined`), so `ErrorBody` → `DetailedErrorBody[]` and `ErrorBody` → `DetailedErrorBody | undefined` stay `breaking`. So does a retype under a generic that may take its argument: `Sink<ErrorBody>` → `Sink<DetailedErrorBody>` narrows what `Sink<T>.accept(value: T)` takes, and nothing in a type text or in the snapshot says how a generic uses its argument. The name is read through a generic only when it is one known to hand its argument back, a promise (`Promise<T>`, `PromiseLike<T>`, `Awaitable[T]`) or a collection (`Array<T>`, `Set<T>`, `Iterable<T>`, `list[T]`, `Sequence[T]`), and the SDK declares no type of that name itself. The declaration answers for code that reads the value: a return, a field. A field of a type callers build is written as well, and the declaration says nothing of what the subtype asks of a writer, so such a field is asked that on its own, as the fork of it is: the retype is `soft-risk` when the subtype takes what callers supply for the old type (`interface OwnerWithCode extends Owner { code?: string }`) and keeps its severity when it asks them for more (`code: string`). See [A retype of a field callers supply](#a-retype-of-a-field-callers-supply). A field the snapshot records as newly optional keeps its severity too (`failure: ErrorBody` → `failure?: DetailedErrorBody`), whose two type texts are the same: see [A retype that also changes when the value may be absent](#a-retype-that-also-changes-when-the-value-may-be-absent). A parameter is asked the reverse question, below.

A callable that takes a type in part builds the fields the part keeps, and only those. `create(options: Omit<Owner, 'body'>)` and `create(options: Pick<Owner, 'name'>)` take no `body`, so `Owner.body` is a field their callers read, and its retype to a declared subtype is `soft-risk` as on a type no callable takes; under `Partial<Owner>` callers may still pass a `body`, and the retype is `soft-risk` only when the subtype asks no more of them than the old type did. [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members) says how the part is read. A name read through a wrapper that says "or no value" (`Option<T>`, `Optional[T]`, `Nullable<T>`) is held to the rule for a generic: where the SDK declares a type of that name itself, nothing says the type hands its argument back, and a retype under it keeps its severity.

```
Compat report:
  0 breaking, 1 soft-risk, 0 additive

  Soft-risk:
    [field_type_changed] PetsError.body — Type changed for "PetsError.body" from "ErrorBody" to "DetailedErrorBody"
      hint: Field type swap from "ErrorBody" to "DetailedErrorBody" narrows to a declared subtype — "DetailedErrorBody" extends "ErrorBody", so every value of the new type is still a value of the old one. Code that reads the value continues to work; only code that produces one (a test double, an override) has to supply "DetailedErrorBody".
```

### A parameter retyped to a type that takes every old argument

`parameter_type_narrowed` is reported for every parameter whose type text changed, whichever way. It is `soft-risk` when the new type accepts every value of the old one, since no call site then stops compiling, and `breaking` otherwise. The category does not change.

This is the reverse of what a field or a return is asked. A value callers read may narrow to a subtype: what they get is still what they expected. A value callers pass may widen to a supertype, or to a shape that takes more: what they give is still taken.

```
Compat report:
  0 breaking, 1 soft-risk, 3 additive

  Soft-risk:
    [parameter_type_narrowed] PetsClient.get — Parameter type changed for "options" on "PetsClient.get"
      hint: Parameter type swap from "RequestOptions | undefined" to "RetryRequestOptions | undefined" accepts every argument callers pass today — "RetryRequestOptions" keeps every field of "RequestOptions" and requires none that "RequestOptions" did not. Call sites continue to compile; only code that names "RequestOptions" explicitly may want the new type.
```

Which rule decides is the policy's `parameterTypesAreStructural`.

**By shape, where it is `true` (Node).** Both type texts are read as unions, a text that is no union as a union of one, and each member of the old union has to be accepted by a member of the new one. Each member is read for what it is, the old one in the baseline and the new one in the candidate, and a member accepts another when it is

- an array, or a generic known to hand its argument back, of a type that accepts the old one's: `Old[]` → `New[]`, `Promise<Old>` → `Promise<New>`, `Set<Old>` → `Set<New>`. The generics are the ones a narrowed field or return is read through (a promise, a collection; see [above](#detected-patterns)), on the same condition that the SDK declares no type of that name itself. A `readonly` array takes a writable one (`Old[]` → `readonly New[]`), and a writable array does not take a `readonly` one;
- an object type that keeps the old one's fields, each of the two declared (an interface, an object type alias) or written in place (`{ timeout?: number }`). It keeps them when it
  - has every field of the old type. A caller may write any of them in an object literal at the call site, and TypeScript refuses a literal that names a field the parameter's type does not have (TS2353), though it would take the same value from a variable;
  - gives each a type that accepts the old field's, which is this same question asked of the two field types;
  - requires no field the old type did not require.

  Two types that refer to themselves (`Tree.children: Tree[]` → `Tree2.children: Tree2[]`) are settled as a compiler settles them: their pair holds unless one of their fields says otherwise. A type without fields takes any object and does not say what callers pass, so it is accepted by another without fields only.

  A field's type is weighed as it stands, an `undefined` included. A declared type's field is read as the checker resolves it (`resolvedType` where the snapshot records one beside the text baselines hold; see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)): without the `undefined` optionality adds, and with one the SDK wrote under `exactOptionalPropertyTypes`, where an optional `name?: string | undefined` takes a value an optional `name?: string` does not. An object type written in place is printed with `| undefined` on each optional member unless the SDK is compiled with that option, and nothing in its text says which of the two it is. So an optional member written in place with one is not accepted by a declared field without one (`options: { timeout?: number }` → `options: RequestOptions` stays `breaking`), though the reverse is, and so are two object types written in place.

A type alias the snapshot records by its text (`type PetId = string | number`) is read as that text, on either side.

So the new type may add optional fields, make required fields optional, widen a field's type and add members to a union, and `string` → `string | number`, `T` → `T | null` and a required parameter made optional (`T` → `T | undefined`) are all `soft-risk`. Two members of one text are read the same way, and not taken for one type: `Options` may have lost a field between the two snapshots, and `Id[]` may stand over a type alias that lost a member. Nothing else may say so, since a type alias's text is compared nowhere and `oagen verify` leaves a type the spec does not derive out of its comparison.

An enum is read by its members: the same enum, by its name, takes every old value when it kept each member with its value, and may have gained one.

Nothing else is read into. A primitive, a literal and each of the following is accepted as the same text only, and only when every type the text depends on is declared alike in both snapshots (`Partial<Options>` changes with `Options`): any other generic's argument (`Sink<Old>` → `Sink<New>`, `Record<string, Old>` → `Record<string, New>`, since whether a `Sink<Old>` is taken where a `Sink<New>` is expected depends on how `Sink` uses its argument), a tuple, a function type, a literal its primitive would take (`'asc'` → `string`) and `unknown`.

**By declaration, where it is `false` (every other language).** The old type declares, directly or through the types it extends, that it extends the new one, as the candidate's `extends` records it (a PHP class's base, a Python model's base under `hints.modelBaseClasses`), and the retype does nothing else: both texts are one type's name under the same optional spelling and at most one array suffix (`?RetryOptions` → `?BaseOptions`). Two classes with the same fields are not related by it, and a generic's argument is not read: a Python `list[RetryOptions]` is no `list[BaseOptions]`, since a list is written to as well as read.

| A parameter retyped from → to                                                                                 | Node      | PHP, Python models |
| ------------------------------------------------------------------------------------------------------------- | --------- | ------------------ |
| a type → one that extends it and adds an optional field (`RequestOptions` → `RetryRequestOptions`)            | soft-risk | breaking           |
| a type → one that extends it and adds a required field                                                        | breaking  | breaking           |
| a type → one it extends (`RetryOptions` → `BaseOptions`), where the old type has a field of its own           | breaking  | soft-risk          |
| a type → one it extends, where the old type adds no field                                                     | soft-risk | soft-risk          |
| a type → an unrelated one with the same fields, or with those and optional ones more                          | soft-risk | breaking           |
| a type → one where a field is now optional, or a field's type is wider                                        | soft-risk | breaking           |
| a type → one where a field is now required, is retyped to a type that does not take the old one's, or is gone | breaking  | breaking           |
| `string` → `string \| number`, `T` → `T \| null`, a required parameter made optional                          | soft-risk | breaking           |
| `string \| number` → `string`, `T \| null` → `T \| undefined`, an optional parameter made required            | breaking  | breaking           |
| `Old[]` → `New[]`, `Promise<Old>` → `Promise<New>`, where `New` takes every `Old`                             | soft-risk | breaking           |
| `Old` → `New[]`, `Old` → `Promise<New>`, `Sink<Old>` → `Sink<New>`                                            | breaking  | breaking           |
| `T` → `T \| undefined` over a type parameter or an unexported type that did not change                        | soft-risk | breaking           |
| the same where the type parameter's constraint or default, or the unexported declaration, changed             | breaking  | breaking           |

The right column holds where the surface records the old type with its supertype: a PHP class with a public property of its own (one that declares none is recorded as a plain class, without a base, and its retype stays `breaking`), a Python model under `hints.modelBaseClasses`. The other extractors record no supertype, so every row is `breaking` there. A Python `TypedDict` records none either: a type checker accepts it by its keys, as it accepts a TypeScript type, and this column is for a type that a caller builds by its name. The row of arrays and promises is Python's `list[RetryOptions]` → `list[BaseOptions]` in that column; PHP has no typed arrays.

The third row is the one where the two kinds of language part. A PHP caller passes a `RetryOptions` it built, which is a `BaseOptions`. A TypeScript caller may write `get(id, { maxRetries: 2 })`, and `BaseOptions` has no `maxRetries`: the declaration says nothing a literal can use, so it is not read there at all, and the fields decide with or without it.

The old type is read from both snapshots. A value callers pass today is a value of the type as the baseline declares it, and the code that names the type will be compiled against the candidate's declaration of it; the retype is `soft-risk` only when the new type accepts both. A type alias the candidate widens to `string | number` while the parameter moves from the alias to `string` is `breaking` for that reason.

Where the snapshots do not say, the retype stays `breaking`:

- the policy does not state `parameterTypesAreStructural`, as in every snapshot written before the key existed;
- a type is not declared in the snapshot (another package's, a generic's instantiation, a type the SDK does not export), or is a class, whose properties carry no optionality: it is weighed by no field, and accepted as the same name only, on the conditions below;
- a name that stands on both sides is declared in a way the two snapshots cannot tell alike (see "One name on both sides" below);
- a name is the SDK's own without being declared in the snapshot (a type parameter of the method or of its class, a type the entry point does not export), and the two snapshots do not list it with the same text (see "A name neither snapshot declares" below);
- a type's fields are not all a value may carry: it has an index signature or a call signature, or the extractor does not say (`hasUnlistedMembers`, see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members));
- a field's optionality is not recorded, or a type extends something the snapshot does not record the same way (`extends Partial<Base>`);
- the extractor cut a type text short (`"a" | "b" | ... 12 more ... | "z"`): what it left out of the old type may be missing from the new one, so the cut member is accepted by nothing, the same text included.

**One name on both sides.** A name that stands in both texts (`Options` → `Options | undefined`, a field of type `Options` in the old type and the new one, `Record<string, Options>`) is one type only when the two snapshots declare it alike, and a declaration may change with no named member to show it: `interface Options { [key: string]: string }` to an index signature of `number` leaves every field as it was, and `get({ id: 'x' })` stops compiling. So the two declarations are compared by everything the snapshot records of them, and a type it does not record enough of is not taken for the same type because it has the same name:

| A type both snapshots declare under one name                                                                                                                                                                                                                                           | Is one type when                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a type alias recorded by its text (a union, a function type, a conditional type), and an object alias that takes type parameters (`{ [K in keyof T]?: string }`)                                                                                                                       | the text is the same, and every type it names is one type in turn                                                                                      |
| an interface or an object alias recorded whole                                                                                                                                                                                                                                         | its fields are the same, inherited ones included, each with the same optionality and type text                                                         |
| an interface or an object alias with an index, call or construct signature, or one that extends an instantiation (`extends Partial<Base>`)                                                                                                                                             | its own fields, the entries of its `extends` and the texts of those signatures (`unlistedMembers`) are the same, in the same order                     |
| a type that takes type parameters                                                                                                                                                                                                                                                      | it names the same parameters in the same order (`typeParameters`), beside the row it falls under                                                       |
| an enum                                                                                                                                                                                                                                                                                | it has the same members with the same values. Where the enum is the parameter's own type, or an array's or a field's, it may also have gained a member |
| a class                                                                                                                                                                                                                                                                                | never: its properties carry no optionality and its private members are not in the snapshot                                                             |
| a type one snapshot does not declare, a type recorded by name only, a type with a member that has no text (an alias with a symbol-keyed member beside an index signature), an enum with no member recorded, a type of a snapshot written before `unlistedMembers` and `typeParameters` | never                                                                                                                                                  |

**A name neither snapshot declares.** A primitive, a global and a type of another package are one type: `since: Date` → `Date | undefined` is `soft-risk`. A name the SDK declares itself is not one type because no snapshot records it. `T` may be the method's own type parameter or its class's, and `Filter` an interface a module keeps to itself, and both change with the SDK:

```ts
// old
get<T extends string>(petId: T): Promise<void>;
// new
get<T extends number>(petId: T | undefined): Promise<void>;
```

`client.get('1')` no longer compiles (TS2345), and the parameter's line is the only one in the report. So the `nodeExtractor` lists, on whatever carries a type text, the names in it that the SDK declares and the snapshot does not record, each with what it stands for as a text (`localNames`, see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)). A listed name is one type only when both snapshots list it with the same text:

| A name a snapshot lists as the SDK's own                                                                                                                                                                                                                | Its text                                                                                 | Is one type when                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a type parameter in scope where the parameter is declared: the method's, its class's                                                                                                                                                                    | the whole list that declares it: `<T extends string>`, `class <T extends string, U = T>` | both list it with the same text. The constraint, the default, the other parameters and their order are all `get<'a'>(…)` and `PetsClient<'a'>` depend on, and a `T` that moved from the class to the method is another one |
| an interface, a type alias, an enum or a constant the entry point does not export, at the top of a module or of a namespace                                                                                                                             | the declaration, printed without comments                                                | both list it with the same text. It is compared as a text and not weighed by field: an optional member added to an unexported interface is a change of it                                                                  |
| a class, a namespace, a function, a declaration inside a function, an import under another name than the SDK's declaration (`import { Species as S }`), and any word of a text that is not one type (`(Anonymous class)`, a text the checker cut short) | none                                                                                     | never                                                                                                                                                                                                                      |
| a name one snapshot lists and the other does not: a baseline written before the key, a name that was a type and is a type parameter now                                                                                                                 |                                                                                          | never                                                                                                                                                                                                                      |

The text of a listed name is read in turn. `<T extends Shape>` is the same list while `Shape` lost a field, so every name the text uses has to be one type as well, whether a snapshot declares it or lists it.

A name is listed by what the SDK's sources declare under it, since a type text says the name and nothing else. Where two modules each keep an interface `Filter` to themselves, both declarations are its text, and a change of either is a change of the name. For the same reason a listed name is not read as the type a snapshot declares under that name. With `get<Options extends string>(options: Options)` beside an exported `interface Options { limit: number }`, the parameter's `Options` has none of the interface's fields, is no member of an enum of that name and does not stand for what a type alias of that name stands for; and a type parameter named `Promise` is not the promise a retype is read through. So a retype from such a name to another type (`options: { limit: number }`) is never credited, whatever the two lists say. Where the name stands on both sides, both have to hold: the two lists agree, and so do the two declarations.

Each text is read with the names its own symbol lists: a parameter's, a field's, and a type's for its supertypes, its index and call signatures and the text a type alias stands for. So `options: Options` → `Options | undefined` is `breaking` when the exported `Options` has a field of an unexported type that changed.

The other extractors list no name, and their languages are asked the declared rule, which reads none: a PHP or Python parameter made nullable is `breaking` whatever its type is made of. A baseline written before the key lists none either. Diffed against a candidate written before it too, a name neither declares is one type, as it was; against a candidate that lists the name, it is not, until the baseline is extracted again.

The list is read to weigh a retype the classifier reported. A constraint or an unexported type that changed under a parameter whose own text stayed the same (`get<T extends string>(petId: T)` → `get<T extends number>(petId: T)`) is no retype, and is not reported.

A parameter's old and new type are not recorded as a rename: the change of an unrelated field or return between the same two types is judged on its own.

### How the two types are found

A snapshot records a type as the text its extractor wrote (`CompatTypeRef.name`), and the differ looks the old and the new type up by the name that text carries (`bareTypeName` in `src/compat/type-names.ts`). It reads the name through:

- an optional or nullable spelling, in any order and spacing: `X | undefined`, `X | null`, `null | X`, `X | None`, `Union[X, None]`, `X | nil`, `?X`, `X?`, `*X`, `Optional[X]`, `NotRequired[X]`, `Option<X>`, `Nullable<X>`, `T.nilable(X)`
- one array suffix: `X[]`
- one single-argument generic: `Promise<X>`, `List<X>`, `Iterator[X]`

An optional spelling says nothing about the type the value has when it is there, so it is read through wherever the lookup looks: around the whole type, around an array's element (`(X | null)[]`, `X?[]`) and around a generic's argument (`Promise<X | undefined>`, `list[Optional[X]]`). A text is looked up exactly as the same text without its optional spellings is: `ErrorBody | undefined` → `ErrorBodyWithCode | undefined` on an optional class property, `ErrorBody | None` → `ErrorBodyWithCode | None` on a Python model field and `?ErrorBody` → `?ErrorBodyWithCode` on a PHP promoted property are each the retype `ErrorBody` → `ErrorBodyWithCode`.

```
Compat report:
  0 breaking, 1 soft-risk, 3 additive

  Soft-risk:
    [field_type_changed] PetsError.body — Type changed for "PetsError.body" from "ErrorBody | undefined" to "ErrorBodyWithCode | undefined"
      hint: Schema "ErrorBodyWithCode" looks like "ErrorBody" with additional fields. Consider adding the new fields to "ErrorBody" instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.
```

A text that names no single type is not looked up, with or without an optional spelling, and a retype there stays `breaking`: a union of several types (`A | B`, `A | B | null`), a generic with several arguments (`Record<string, X>`), a nested array or generic (`X[][]`, `Promise<X[]>`), an object or function type.

The lookup reads the name only. A retype that also adds or drops an optional spelling (`ErrorBody` → `ErrorBodyWithCode | null`) is found the same way, and is then asked what the next section says. A change of the spelling alone (`ErrorBody` → `ErrorBody | null`) names the same type on both sides, so it is an ordinary `field_type_changed` and stays `breaking`.

### A retype that also changes when the value may be absent

A schema fork, a rename and a declared subtype are each downgraded for being a change of the type's name and nothing more. A retype that also makes the value optional or nullable is more than that: with `lastError(): ErrorBody` retyped to `ErrorBodyWithCode | undefined`, `client.lastError().message` no longer compiles under `strict`, whatever `ErrorBodyWithCode` holds. So a `field_type_changed` or a `return_type_changed` is downgraded, by any of these rules, only when

- the two type texts say the same of the value being absent, and
- the field is not one the snapshot records as newly optional, on a type something may read.

Otherwise it stays `breaking`, and gets no hint: with the new fields added to `ErrorBody` instead, the value would still have become optional.

```
Compat report:
  4 breaking, 0 soft-risk, 3 additive

  Breaking:
    [return_type_changed] PetsClient.lastError — Return type changed for "PetsClient.lastError" from "ErrorBody" to "ErrorBodyWithCode | undefined"
    [field_type_changed] PetsError.body — Type changed for "PetsError.body" from "ErrorBody" to "ErrorBodyWithCode | undefined"
    [field_type_changed] PetsError.detail — Type changed for "PetsError.detail" from "ErrorBody" to "ErrorBodyWithCode | null"
    [field_type_changed] Pet.failure — Type changed for "Pet.failure" from "ErrorBody" to "ErrorBodyWithCode"
```

**What the two texts say.** Each optional spelling the lookup reads through admits an absent value, and the two texts have to admit the same ones (`admitSameAbsentValues` in `src/compat/type-names.ts`). A spelling is read for what it means, not for how it is written, so the spellings a language has for one absent value are the same:

| Absent value              | Spelled                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `null`                    | a union member `null`, in any case; PHP's `?X`                                                    |
| `undefined`               | a union member `undefined` (TypeScript, where it is another value than `null`)                    |
| `None`                    | a union member `None`, `Union[X, None]`, `Optional[X]` (Python)                                   |
| `nil`                     | a union member `nil` (Elixir), `T.nilable(X)` (Sorbet)                                            |
| a key that may be missing | `NotRequired[X]` (Python), which is not a key that holds `None`                                   |
| an optional mark          | a trailing `?` (Kotlin, Swift, C#), `Optional<X>` (Swift), `Nullable<X>` (C#), `Option<X>` (Rust) |
| a nil pointer             | a leading `*` (Go)                                                                                |

| The retype                                                                                                                                                                                                | The two texts                    | Reported  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | --------- |
| `ErrorBody` → `ErrorBodyWithCode`                                                                                                                                                                         | admit no absent value            | soft-risk |
| `ErrorBody \| undefined` → `ErrorBodyWithCode \| undefined`, `undefined \| ErrorBody` → `ErrorBodyWithCode \| undefined`                                                                                  | admit the same value             | soft-risk |
| `Optional[ErrorBody]` → `ErrorBodyWithCode \| None`, `?ErrorBody` → `ErrorBodyWithCode\|null`                                                                                                             | admit the same value             | soft-risk |
| `ErrorBody` → `ErrorBodyWithCode \| null`, `ErrorBodyWithCode \| undefined`, `ErrorBodyWithCode \| None`, `?ErrorBodyWithCode`, `ErrorBodyWithCode?`, `*ErrorBodyWithCode`, `Optional[ErrorBodyWithCode]` | the new one admits a value more  | breaking  |
| `ErrorBody \| undefined` → `ErrorBodyWithCode`, and each of the row above the other way around                                                                                                            | the new one admits a value less  | breaking  |
| `ErrorBody \| null` → `ErrorBodyWithCode \| undefined`                                                                                                                                                    | admit different values           | breaking  |
| `ErrorBody[] \| null` → `(ErrorBodyWithCode \| null)[]`, `Promise<ErrorBody \| null>` → `Promise<ErrorBodyWithCode> \| null`                                                                              | admit the value at another place | breaking  |

The values are compared at each place the lookup reads a name through a spelling: around the whole type, around an array's element and around a generic's argument, since a list that may be missing is not a list of values that may be. A union names a value once however often it is written (`Optional[X | None]` is `X | None`). A pointer and an optional mark wrap the type instead, and one more of either is a value more: `**X` is not `*X`, and `Option<Option<X>>` is not `Option<X>`.

A value that may no longer be absent is `breaking` as well, though code that reads it still compiles. The same change without the retype (`ErrorBody | undefined` → `ErrorBody`) is a `return_type_changed` that nothing downgrades: code that hands back `undefined` there, an override or a test double, no longer compiles. The retype is not credited beyond it.

Nothing else that stands around the two names is compared here: `ErrorBody` → `ErrorBodyWithCode[]` is a schema fork as before. On a field callers supply, TypeScript's rule in the next section weighs the two texts whole, and a list where one value was passed is refused there.

**What the snapshot records beside the text.** A TypeScript interface's field and an object type alias's member carry their `?` in `optional` and not in their type text (see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)): `failure: ErrorBody` → `failure?: ErrorBodyWithCode` is `ErrorBody` → `ErrorBodyWithCode` in the two texts, with `optional` going from `false` to `true`, and `pet.failure.message` no longer compiles. That retype is `breaking` too, as the last line of the report above. It is read in the languages where a field that was left out is one a reader finds missing with nothing in the field's type to say so: TypeScript, and Elixir, whose extractor takes the `| nil` out of a key's type and records it as the field's optionality. In the other languages `optional` says the field has a default (a Python model, PHP, Kotlin) or an `omitempty` tag (Go), so a reader gets a value as before, and where the value itself may be missing the type text says so (`Optional[X]`, `?X`, `X?`, `*X`), which is also what C#, Rust and Swift derive `optional` from. So `failure: Optional[ErrorBody]` → `failure: Optional[ErrorBodyWithCode] = None` on a Python model stays `soft-risk`. For a Python `TypedDict` key, `optional` tells that a caller can omit the key. The type text shows this only with `NotRequired[X]`, which is read as a key that can be absent. The text shows nothing when only `total=False` makes the key optional.

**Only a field something may read.** A field that becomes optional is found missing by the code that reads it, and a type callers only build has none: with `create(options: CreatePetOptions): void`, `pets.create({ owner })` compiles as before when `owner: Owner` becomes `owner?: OwnerWithCode`, and a field its builders may now leave out takes nothing from what they pass. So that retype keeps the downgrade, where `OwnerWithCode` asks no more of its builders than `Owner` did (`code?: string` here; see [A retype of a field callers supply](#a-retype-of-a-field-callers-supply)):

```
Compat report:
  0 breaking, 1 soft-risk, 3 additive

  Soft-risk:
    [field_type_changed] CreatePetOptions.owner — Type changed for "CreatePetOptions.owner" from "Owner" to "OwnerWithCode"
      hint: Schema "OwnerWithCode" looks like "Owner" with additional fields. Consider adding the new fields to "Owner" instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.
```

A type is one callers only build when a callable or the constructor of a class takes it (see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)) and nothing hands it back to them as a member that is there. What hands a type back is read from the baseline, as what takes it is:

- what a callable returns, under whatever holds it: `CreatePetOptions`, `Promise<CreatePetOptions>`, `CreatePetOptions[]`, `Page<CreatePetOptions>`, a union, a type one of whose fields names it, a subtype that inherits the field. `create(options: CreatePetOptions): CreatePetOptions` has readers again (`pets.create({ owner }).owner.name`), and the retype is `breaking`;
- the type of a class's property: of the client the caller holds, of an error it catches;
- what a parameter may hand back to the caller. A callback's parameter is read by the caller that writes the callback (`on(handler: (event: PetEvent) => void)`), and so may be the argument of any generic that is not known to only hold it (`Handler<PetEvent>`, `WritableStream<PetEvent>`). A call signature of an interface a parameter takes is a callback as well (`interface PetHandler { (event: PetEvent): void }`); an index signature is not (`[name: string]: PetEvent` is one more member the caller supplies);
- a type the SDK neither takes nor hands out, with every type it is built from. An exported type the SDK itself does not use (a webhook's payload) is read by code the snapshot does not show, so a `PetEvent { options: CreatePetOptions }` gives `CreatePetOptions` a reader.

A part is read as a part: a type returned as `Omit<CreatePetOptions, 'owner'>` or `Pick<CreatePetOptions, 'id'>` hands no `owner`, and one returned as `Partial<CreatePetOptions>` hands an `owner` its readers already allow to be missing, so neither gives the field a reader.

Where the snapshot cannot tell, the field is taken to have a reader and the retype stays `breaking`. A type nothing takes or returns is one of these, as above. So is a type a parameter takes under a generic that is not a promise, a collection, or `Partial`, `Pick` or `Omit` (`Readonly<CreatePetOptions>`, `Record<string, CreatePetOptions>`, the SDK's own `Box<CreatePetOptions>`), and one a callback returns (`each(build: () => CreatePetOptions)`): a text with a function type is read whole, since which of its names are the function's parameters is not told apart. For the same reason a type only a method of an interface takes is not one callers only build, where the SDK hands that interface out (`interface PetsApi { create(options: CreatePetOptions): void }`, held by the client): the method is a member with a function type and no callable, so nothing is seen taking the type.

One reader is not counted: a caller that overrides a method of one of the SDK's classes and reads there what the method is handed. With `abstract class PetListener { abstract onPet(event: PetEvent): void }` and `subscribe(listener: PetListener)`, the caller's own `onPet` reads a `PetEvent`, and a retyped field of it that turns optional keeps its downgrade though that caller no longer compiles. The snapshot records a class's method the same whether callers call it or implement it, with no `abstract` and none of the class's supertypes, and a class the SDK takes is as often one of its own that it holds (the client a resource class is constructed with) as one the caller writes: reading every such method as handed back would leave `create(options: CreatePetOptions)` with a reader in any SDK whose resource classes take the client. The same holds for a property of a class with a function type that the caller assigns (`pets.onPet = (event) => …`), which the snapshot records as a method. The line stays in the report as `soft-risk`, with its hint. An interface's method is another matter: `interface PetObserver { onPet(event: PetEvent): void }` is the caller's to write, it is recorded as a member with a function type, and it is read as any callback is.

This is about the `?` alone. Spelled in the type text (`owner: Owner` → `owner: OwnerWithCode | undefined`), the same edit is `breaking` on a type callers only build as on any other: without the retype it is a `field_type_changed` that nothing downgrades, where `owner: Owner` → `owner?: Owner` is not reported at all on such a type.

A field that stops being optional (`failure?: ErrorBody` → `failure: ErrorBodyWithCode`) keeps the downgrade. Code that reads it still compiles, the differ reports nothing for `failure?: ErrorBody` → `failure: ErrorBody` where callers only read the field, and where they build its type the field they must now supply is a breaking `field_requiredness_increased` on its own line.

A baseline written before the snapshot recorded `optional` does not say the field was required. The retype of a field that became optional is reported against it as it was, `soft-risk`, until the baseline is extracted again; a spelling in the type text is read from any baseline.

### A retype of a field callers supply

A schema fork and a rename are downgraded because the new type has every field of the old one, and a declared subtype because every value of it is one of the old type: each is what code that reads the value needs. A field of a type callers build is written as well: with `CreatePetOptions.owner: Owner` retyped to a new `OwnerWithCode { code: string; name: string }`, code that reads `owner.name` still compiles and `pets.create({ owner: { name: 'Rex' } })` does not (`Property 'code' is missing in type '{ name: string; }' but required in type 'OwnerWithCode'`). So on a field callers supply, a `field_type_changed` is downgraded, by any of these rules, only when the new type still takes what callers supply for the old one. Otherwise it stays `breaking`, and gets no hint: with the required field added to `Owner` instead, callers would have to supply it just the same.

```
Compat report:
  1 breaking, 0 soft-risk, 3 additive

  Breaking:
    [field_type_changed] CreatePetOptions.owner — Type changed for "CreatePetOptions.owner" from "Owner" to "OwnerWithCode"
```

**Which fields.** The fields of the types callers build, in the parts a callable takes (see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)): `create(options: CreatePetOptions)`, a parameter of the constructor of a class, a type one or more fields down from either, a type taken as an array, a map or a `Partial<…>`. A type that is both taken and returned counts as taken, and so does a callback's parameter type. A field callers only read keeps the downgrade as before: a field of a type that is only returned or that nothing takes, and a field the parameter leaves out (`Omit<CreatePetOptions, 'owner'>`, a `Pick` that does not list it). A return is never asked.

This is asked beside [what the retype says of the value being absent](#a-retype-that-also-changes-when-the-value-may-be-absent), and a retype is downgraded only when both allow it. On a type callers only build, a field that turns optional as it is retyped (`owner: Owner` → `owner?: OwnerWithCode`) has no reader to find it missing, so what `OwnerWithCode` requires is all that decides it: `soft-risk` with `code?: string`, `breaking` with `code: string`. On a type that is also returned, the same edit is `breaking` either way.

**Which rule decides** is the policy's `parameterTypesAreStructural`, as for a retyped parameter.

- **By shape, where it is `true` (Node).** A caller writes the value in place, as an argument, so the field's two type texts are asked exactly what a retyped parameter's are ([above](#a-parameter-retyped-to-a-type-that-takes-every-old-argument)): the new type has every field of the old one, each with a type that accepts the old field's, and requires none the old one did not require, read through a union, an array and a promise or a collection.
- **By what the type requires of its builder, where it is `false` (every other language).** A caller builds the value by naming its type (`Owner(name='Rex')`), and has to name the new one whatever it holds: that is the migration the `soft-risk` line stands for. What it built the old type from still has to build the new one, so the type the new text names has every field of the type the old text names, requires none that type did not require, and keeps each field under a type that takes every value of the old field's type ([below](#how-a-kept-field-of-a-supplied-type-is-weighed)). A field is required as [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members) says for each extractor: a Python model field or a PHP promoted property without a default, a `TypedDict` key with `Required[…]`, or with no `NotRequired[…]` in a class with no `total=False`, a Go field without `omitempty`, a Rust field that is no `Option`. What stands around the two names of the retype itself is not weighed there (see [How the two types are found](#how-the-two-types-are-found)).

| `CreatePetOptions.owner` retyped from `Owner` to a new type that                                                 | Node      | Python    | The other languages |
| ---------------------------------------------------------------------------------------------------------------- | --------- | --------- | ------------------- |
| has the same fields, or those and optional ones more (`code?: string`, `code: str \| None = None`)               | soft-risk | soft-risk | soft-risk           |
| has a required field more (`code: string`)                                                                       | breaking  | breaking  | breaking            |
| requires a field `Owner` let callers leave out (`nick?: string` → `nick: string`)                                | breaking  | breaking  | breaking            |
| holds a model that moved to a new type in turn, which requires a field more (`home: Home` → `home: HomeWithZip`) | breaking  | breaking  | breaking            |
| lets callers leave out a field `Owner` required, under the same type (`nick: str` → `nick: str = ""`)            | soft-risk | soft-risk | soft-risk           |
| gives a field another type (`name: string` → `name: number`, `name: str` → `name: int`)                          | breaking  | breaking  | breaking            |
| gives a field a wider type (`name: string` → `name: string \| number`, `nick: str` → `nick: str \| None = None`) | soft-risk | soft-risk | breaking            |
| gives a field a narrower type (`name: str \| int` → `name: str`)                                                 | breaking  | breaking  | breaking            |
| spells a field's type another way (`Optional[str]` → `str \| None`, `?string` → `string\|null`)                  | soft-risk | soft-risk | breaking            |
| is a list of the new type where one value was passed (`Owner` → `OwnerWithCode[]`)                               | breaking  | soft-risk | soft-risk           |
| the same retype on a field callers only read, whatever the new type requires                                     | soft-risk | soft-risk | soft-risk           |

The table is what the code that writes the field is asked. Where something reads the field as well (a type that is also returned), the fork is also asked what its reader finds, and the wider `name` is `breaking` there: see [A schema fork that keeps a field under another type](#a-schema-fork-that-keeps-a-field-under-another-type).

A declared subtype is asked the same as a fork. `interface OwnerWithCode extends Owner { code?: string }` is `soft-risk` on such a field whether `OwnerWithCode` is new (the fork rule credits it, since the snapshot lists the inherited `name` under it) or was there before (the declared-subtype rule does), and with `code: string` it is `breaking` either way. So a subtype is `breaking` on a field callers supply only when it asks them for more, as a fork is, and whether the type already existed decides the hint, never the severity.

**An enum** has no field to require. Two enums are asked, in every language, whether the new one has every value of the old one, by the wire values the rename rule compares: a renamed enum keeps its downgrade, and a retype to an enum that lost a value does not.

#### How a kept field of a supplied type is weighed

Where `parameterTypesAreStructural` is `false`, a field the new type keeps has to take every value callers supply for the old one. With `CreatePetRequest.owner: Owner` retyped to a new `OwnerRecord` that keeps `name: str` as `name: int`, `OwnerRecord(name='Rex')` no longer fits, and the retype is `breaking` with no hint:

```
Compat report:
  1 breaking, 0 soft-risk, 2 additive

  Breaking:
    [field_type_changed] CreatePetRequest.owner — Type changed for "CreatePetRequest.owner" from "Owner" to "OwnerRecord"
```

The two type texts of the field are compared as the differ compares a field that changed in place (see [A schema fork that keeps a field under another type](#a-schema-fork-that-keeps-a-field-under-another-type)). The new type takes the old one's values when one of these holds:

- **The two texts are one type.** The same text, and in Python two spellings of one type (`Optional[str]` and `str | None`, `List[str]` and `list[str]`) and one union with its members in another order.
- **The new type is a union that holds every member of the old one** (Python). `name: str` kept as `name: str | int` and `nick: str` kept as `nick: str | None = None` take every value callers pass. A type that is no union is its one member. A `Literal` of several values is the union of the `Literal`s of each (PEP 586), so `Literal["a"]` kept as `Literal["a", "b"]` is held, and `Literal["a", "b"]` kept as `Literal["a"]` is not.
- **One of the two with a declared type's name swapped**, where the new type takes what callers supply for the old one, asked in turn: `home: Home` → `home: HomeWithZip`, `dict[str, Home]` → `dict[str, HomeWithZip]`, `Home` → `HomeWithZip | None`. Two enums swapped that way are asked for their values. Each pair of types is asked once, and two types that refer to themselves end. Where more than one name could have been swapped (`Home` → `HomeB | HomeC`), each of the types has to take the old one's values, so the answer does not turn on the order a union is written in.

A name is swapped only where the name of a type can stand. A value is no such place: `Literal["Home"]` kept as `Literal["HomeB"]` is a change of the value, and is `breaking` whether or not the SDK declares types `Home` and `HomeB`. The same holds for the metadata of `Annotated[T, …]` (`Annotated[str, "Home"]`), and for a string literal in a language that does not read a quoted name as the name (TypeScript's `'Home'`). A Python forward reference is a name: `"Home"` → `"HomeB"` is the swap `Home` → `HomeB`.

Any other kept field is refused: another type (`str` → `int`), a member less (`str | int` → `str`, `Optional[str]` → `str`), a list where one value was passed (`Home` → `list[Home]`), two names swapped at once. Nothing is read of a type but its members:

- a union inside an argument is a part of that type, so `list[str]` kept as `list[str | int]` is refused: a list is written to as well as read, and is no list of the wider type;
- no type is read as a supertype of another, so `str` kept as `Any` or `object`, and `int` kept as `float`, are refused;
- a spelling the classifier does not read is another type: a qualified name (`typing.Optional[str]`), a module alias, a typing form inside an annotation that is quoted whole.

This is the mirror of what a reader of the field is asked. A reader must be handed no value it did not handle, so a wider kept field is `breaking` for it. A writer's values must still fit, so a wider kept field is `soft-risk` on a type callers only build, and `breaking` on a type that is also returned.

**A `TypedDict` key.** `NotRequired[...]` and `Required[...]` say whether the key may be left out. The snapshot records that as the key's `optional`, which the rule above weighs ("requires none that type did not require"). So the form is no part of the key's type: `name: str` kept as `name: NotRequired[str]` asks less of a builder and is `soft-risk`, `NotRequired[str]` kept as `NotRequired[int]` is `breaking`, and `NotRequired[str]` kept as `str` is `breaking` because the key is newly required. The form is read where it stands around the whole type, bare or under `typing.` or `typing_extensions.`, and where the SDK declares no type of that name. Under `ReadOnly[...]` or `Annotated[..., …]`, in a quoted annotation and under an alias, the two texts are compared as they are written: the same text on both sides is one type, and a form on one side only is `breaking`.

**The other languages compare the exact text.** The classifier has one reading for the spellings of a type in Python only. In PHP, Go, Kotlin, C#, Rust, Swift, Ruby and Elixir, two texts are one type only when they are the same text, and no text is read for a union. So a kept field that is only respelled (`?string` → `string|null`, `List<String>` → `kotlin.collections.List<String>`) is `breaking` there, and so is one made optional in the language's own way (`String` → `String?`, `string` → `?string`). A name swapped under the same text (`[]Home` → `[]HomeWithZip`) is asked in turn as in Python.

**Where the snapshots do not say, the retype stays `breaking`.** The question is whether callers break, and a type the snapshot does not record whole cannot be said to take their values:

- a class, whose properties carry no optionality;
- a field whose optionality is not recorded: a PHP property declared in the class body, a key of a Python class that extends a different `TypedDict` class, a key of a `TypedDict` whose `total` is not a literal (`total=FLAG`), and every field of a baseline written before the snapshot recorded `optional`. For a `TypedDict` key, that is each baseline from before the extractor read `NotRequired[…]`, `Required[…]` and `total=False`. Against such a baseline, no fork or rename of a field callers supply is downgraded until the baseline is extracted again;
- a policy that does not state `parameterTypesAreStructural`, which is what says how the language accepts a value: the `policies` of a baseline written before the key, where `compat-diff` takes its policy from the baseline;
- in Node, everything a retyped parameter is not credited for: a type with an index or a call signature or one that does not say (`hasUnlistedMembers`, which no type of a baseline written before the key states), a type that extends an instantiation, the SDK's own generic around the name (`Sink<Owner>` → `Sink<OwnerWithCode>`), and a name the SDK declares itself that the two fields do not list with the same text (`localNames`: `owner: Owner` in a module that keeps an interface `Owner` to itself is not the exported `Owner` whose fields the new type has);
- in the other languages, a type the snapshot lists no fields for: a type alias recorded by name only, a type that extends one the snapshot does not record the same way.

### A schema fork that keeps a field under another type

A schema fork is downgraded because the new type has every field of the old one. That compares the fields' names, and the code that reads a field reads it for its type as well: with `get(id: string): Promise<Pet>` retyped to a new `PetRecord { id: string; name: string | number }`, `pet.name` is still there and `const name: string = pet.name` no longer compiles under `strict` (`Type 'string | number' is not assignable to type 'string'`). So on a value something reads, a fork is credited only when each field the new type keeps hands back a type the old field's type takes: every value of the new field's type is a value of the old field's type. Otherwise the retype stays `breaking`, and gets no hint: with the new fields added to `Pet` instead, `Pet.name` would have had to widen for the same readers.

`update(pet: Pet): Promise<Pet>` moved to that `PetRecord` reports:

```
Compat report:
  1 breaking, 1 soft-risk, 3 additive

  Breaking:
    [return_type_changed] PetsClient.update — Return type changed for "PetsClient.update" from "Promise<Pet>" to "Promise<PetRecord>"

  Soft-risk:
    [parameter_type_narrowed] PetsClient.update — Parameter type changed for "pet" on "PetsClient.update"
      hint: Parameter type swap from "Pet" to "PetRecord" accepts every argument callers pass today — "PetRecord" keeps every field of "Pet" and requires none that "Pet" did not. Call sites continue to compile; only code that names "Pet" explicitly may want the new type.
```

The parameter's line is as it was: the wider `name` takes every argument callers pass. The return's line is the reader's.

**Which lines.** Every `return_type_changed`, and the `field_type_changed` of every field something may read (see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)). A field of a type callers only build, which a callable takes and nothing hands back to them, has no reader: `CreatePetOptions.pet: Pet` → `PetRecord` keeps the downgrade, since the wider `name` takes every value callers pass, and that is [what such a field is asked](#a-retype-of-a-field-callers-supply). A field of a type that is both taken and handed back is asked both, beside [what the retype says of the value being absent](#a-retype-that-also-changes-when-the-value-may-be-absent), and the retype is downgraded only when all three allow it. A type handed back as `Partial<CreatePetOptions>` counts here, where it does not for a field that turns optional: its reader allows for a missing `pet`, and still reads `pet.name` for the type it had. A part that leaves the field out (`Omit<CreatePetOptions, 'pet'>`, a `Pick` that does not list it) hands back nothing to read.

**How a kept field is weighed.** The fields are paired by name, as the fork rule pairs them, and compared by the two type texts the differ compares a field that changed in place by. Two texts it reads as one type are one type: the same text, and in Python two spellings of one (`Optional[List[str]]` and `list[str] | None`) and one union with its members in another order (`str | int` and `int | str`). The order of a union's members is no part of a Python type, so it is not compared: `Optional[Union[str, int]]` is `int | None | str`, a union inside an argument is read the same way (`list[str | int]` is `list[int | str]`), and a member that is written twice counts once. The values of a `Literal[...]` have no order either: `Literal["a", "b"]` is `Literal["b", "a"]`. The arguments of any other generic keep their order (`dict[str, int]` is not `dict[int, str]`), and so do the metadata of `Annotated[T, ...]` and the values of a `Literal` written under a qualifier (`typing.Literal[...]`). So a field that only reorders a union is no change in place, and a fork that keeps it that way keeps the downgrade. What changed of a type under one name is reported on that type's own lines, and a fork is not asked about it a second time. Two texts that are not one type are read as the policy's `parameterTypesAreStructural` says:

- **By shape, where it is `true` (Node).** The two texts are asked what a retyped parameter's are ([above](#a-parameter-retyped-to-a-type-that-takes-every-old-argument)), with the two sides exchanged: each member of the new field's union has to be one a member of the old field's union takes, read through an array, a promise or a collection, a type alias recorded by its text and an object type written in place. So the comparison has a direction: `name: string | number` kept as `name: string` hands back less than before, and the fork is credited. Two object types are asked this section's question in turn, and not the parameter's question the other way around, which would ask the old type for every field the new one adds.
- **By the types they name, where it is not (every other language, and a policy that does not state the hint).** The two texts have to be one text with a type's name swapped, whatever the language writes around the name (`home: Home` → `home: HomeRecord`, `[]Home` → `[]HomeRecord`, `Optional[Home]` → `HomeRecord | None`), and of the two types the new one has to keep what was read on the old one, asked in turn. A name is swapped only where the name of a type can stand: not in a value of `Literal[...]`, not in the metadata of `Annotated[T, …]`, and not in a string literal unless the language reads the quoted name as the name (a Python forward reference). So `kind: Literal["Home"]` kept as `kind: Literal["HomeB"]` is refused, whatever types the SDK declares. No text is read for what it holds beyond that: these languages have no one reader of a union. A kept field whose two texts differ in any other way is refused, the wider one and the narrower one alike, as the differ reports both where the field changes in place.

A kept field of another declared type is how a fork usually nests: `PetList.data: Pet[]` → `PetRecordList.data: PetRecord[]` is credited when `PetRecord` has every field of `Pet`, each with a type the old field's takes, and refused when `PetRecord` widens or drops one. The new type of a kept field need not be new. Each pair of types is asked once, and two types that refer to themselves (`Tree.children: Tree[]` → `TreeRecord.children: TreeRecord[]`) end.

| The new type keeps a field of the old one as                                                                                                | Node      | The other languages                     |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------- |
| the same type, beside fields it adds, required or not                                                                                       | soft-risk | soft-risk                               |
| a wider type (`string` → `string \| number`, a union or a literal union with a member more)                                                 | breaking  | breaking                                |
| a narrower type (`string \| number` → `string`)                                                                                             | soft-risk | breaking                                |
| another type (`string` → `number`)                                                                                                          | breaking  | breaking                                |
| a type that may be absent where it could not (`string` → `string \| null`, `str` → `str \| None`)                                           | breaking  | breaking                                |
| a type that may no longer be absent (`string \| null` → `string`)                                                                           | soft-risk | breaking                                |
| a field its builder may leave out, where the old type required it (`name: string` → `name?: string`)                                        | breaking  | breaking in Elixir, soft-risk elsewhere |
| a required field, where its builder could leave it out                                                                                      | soft-risk | soft-risk                               |
| another declared type with every field of the old one, each under a type the old field's takes (`Pet[]` → `PetRecord[]`)                    | soft-risk | soft-risk                               |
| another declared type that widens or drops a field of the old one                                                                           | breaking  | breaking                                |
| a list of the new type where there was one value, or the reverse (`Owner` → `OwnerRecord[]`)                                                | breaking  | breaking                                |
| another enum, whatever its values                                                                                                           | breaking  | breaking                                |
| the SDK's own generic, or a map, around another type (`Page<Pet>` → `Page<PetRecord>`, `Record<string, Pet>` → `Record<string, PetRecord>`) | breaking  | soft-risk                               |

**A kept field the new type lets its builder leave out** (`name: string` → `name?: string`) is one a reader may find missing where that is what `optional` says: in TypeScript and Elixir, as for [a retyped field that turns optional](#a-retype-that-also-changes-when-the-value-may-be-absent). In Node it is weighed as one member more of the field's union, so `name: string | undefined` → `name?: string` and `name?: string` → `name: string | undefined` hand back what there was. In the other languages `optional` says the field has a default, and the field reads as before. It is read only where both snapshots say the field's optionality: a baseline written before the key does not say its field was required. A class's property records none, and says in its type text when it may be missing (`name?: string` is recorded as `string | undefined`), so a fork between a class and an interface is read from there: `class Pet { name: string }` → `interface PetRecord { name?: string }` is `breaking`.

**Two enums of different names are two types to a reader**, whatever their values: code that compares the field with a member of the old enum does not compile against the new one, or no longer matches. (On a field callers supply, two enums are asked for their values: a writer names the new enum either way.)

**Where the snapshots do not say, the fork is not credited.** The question is whether a reader breaks, and two types that cannot be compared cannot be said to read alike:

- two different types of which a snapshot declares one or neither with its fields: a type the SDK does not export, another package's type, a type alias recorded by name only;
- a kept field whose type text is not recorded as a text. A member that carries no type at all on either side is compared by its name alone, as the classifier compares it;
- in Node, what a retyped parameter is not credited for, the other way around: a generic that is not known to hand its argument back (the SDK's own `Page<Pet>` → `Page<PetRecord>`, `Record<string, …>`, `Partial<…>`), a function type whose text changed, a literal handed where its primitive was read (`string` → `'a' | 'b'`), and an old type with an index or a call signature that the new type does not record the same.

**What it leaves as it was.** The rename rule: a new type that took the place of one that is gone is credited whatever its kept fields are, since the pass that infers a rename through a renamed parent reads a kept field of another type as its very evidence; the removal of the old type is the breaking line of that report. The declared-subtype rule: a new type that says it extends the old one is credited by its declaration, where the fork is refused as well. And what stands around the two names of the retype itself (see [How the two types are found](#how-the-two-types-are-found)).

### A field that becomes optional on a type callers read

Without a retype, `name: string` → `name?: string` on an interface or a type alias changes no type text: the snapshot records it as the field's `optional` going from `false` to `true`. On a type callers read it is a breaking `field_type_changed`, in the category the same edit has when it is written `name: string | undefined` or on a class property:

```
Compat report:
  1 breaking, 0 soft-risk, 0 additive

  Breaking:
    [field_type_changed] Pet.name — Field "name" became optional on "Pet", which callers read through "PetsClient.get": its value ("string") may now be missing
```

An approval or a policy keyed by `field_type_changed` therefore covers the edit however the SDK spells it. The line carries no hint: nothing about the type's name changed.

Where the rule above asks whether something _may_ read a field, to withhold a downgrade, this one asks whether the snapshot _shows_ a reader, since it adds a breaking line (`certainOutputTypes`; see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)). With `Pet.name` going required → optional:

| `Pet` in the baseline                                                                                                       | Reported | A reader written for the old SDK                     |
| --------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------- |
| returned: `Pet`, `Promise<Pet>`, `Pet[]`, `Pet \| null`, `Record<string, Pet>`, `Readonly<Pet>`, `Page<Pet>`                | breaking | `(await pets.get()).name.length` no longer compiles  |
| the type of a class's property: the client's, a thrown error's                                                              | breaking | `error.pet.name.length` no longer compiles           |
| what a callback is handed: `on(handler: (event: Pet) => void)`, a callback among the options a method takes                 | breaking | the handler's `event.name.length` no longer compiles |
| what an indexed access by a type parameter of the method hands out: `listener: (payload: PetEvents[K]) => void`             | breaking | the listener's `pet.name.length` no longer compiles  |
| a type one of those holds, at any depth: `Owner.name` under a returned `Pet { owner: Owner }`                               | breaking | `pet.owner.name.length` no longer compiles           |
| both returned and taken: `update(pet: Pet): Pet`                                                                            | breaking | the reader of the result no longer compiles          |
| returned only in a part that hands no `name` that is sure to be there: `Partial<Pet>`, `Omit<Pet, 'name'>`, `Required<Pet>` | none     | compiles                                             |
| only taken: `create(pet: Pet): void`, `each(build: () => Pet)`                                                              | none     | `pets.create({ id, name })` compiles                 |
| handed out only by the candidate: a method the new SDK adds                                                                 | none     | there is no reader written for the old SDK           |
| neither taken nor handed out by the SDK; under a generic class or a library's generic (`AsyncGenerator<Pet>`)               | none     | a reader may no longer compile: not seen             |

The last row is what the rule gives up for never reporting a break no reader meets: the snapshot records nothing that shows the reader.

A union and an intersection are read for what a reader can count on. Beside a type that may leave a member of that name out (`Pet | Partial<Pet>`, `Pet | Draft` with `name?`, `Pet | { id?: string; name?: string }`), a reader allows for a missing one already, unless it can tell the two apart: by a member only one of them has, by a member both require with no literal in common (`kind: 'cat'`, `kind: 'dog'`), or by what the other is (`Pet | null`, `Pet | string`, `Pet | Pet[]`, a class of the SDK). An intersection in the union is one alternative with the members of all its operands: `Pet | (Named & Tagged)`, with `Named { name?: string }` and `Tagged { id?: string }`, is not reported. Amid a type that requires a member of that name (`Pet & { name: string }`), the member is there whatever `Pet` says; `Pet & Tagged` and `Pet & { requestId: string }` leave `Pet.name` as `Pet` declares it. That holds as long as the other type requires the member: with `Pet & Named`, a `name` made optional on one of the two is not reported, and made optional on both it is reported on both. The same holds one level down: `Pet & { owner: { name: string } }` hands out an `owner` whose `name` is there whatever `Owner` says, so `Owner.name` is not reported through it and `Owner.email` is. Where what stands beside or amid the type does not say which members it has (`Pet | Date`, `Pet | Record<string, string>`, a type parameter), nothing is reported: the reader may no longer compile, and the snapshot does not show what it counted on. What an alias stands with is said of the alias's value and not of what that value holds: with `type Pets = Pet[]`, `Pets & { name: string }` still hands out elements whose `name` is `Pet`'s. What a member of a union holds is read only beside values that are no objects (`Pet[] | null`): the elements of `Pet[] | Draft[]` are either. A name the SDK declares for itself (`localNames`: a type parameter, an interface the entry point does not export) is not read as the exported type of that name. An indexed access by a type parameter of the method (`on<K extends keyof PetEvents>(event: K, listener: (payload: PetEvents[K]) => void)`) is read as the type of each member the parameter can name, where the snapshot shows which members those are (see [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members)).

It is read in TypeScript and Elixir, where a field that is left out reads as a value that is not there, and by the candidate's language; a Python default (`name: str` → `name: str = "Rex"`), a PHP or Kotlin default and a Go `omitempty` tag record `optional` going from `false` to `true` as well and hand a reader a value as before. Both snapshots have to record the field's `optional`: against a baseline written before the key existed nothing is reported until the baseline is extracted again. The other direction is as it was: optional → required is a breaking `field_requiredness_increased` on a type callers build and is not reported on one they only read.

### Example: schema fork

A path's response `$ref` is redirected from `MembershipBaseList` to a brand-new `MembershipBaseWithUserList` whose only difference is an added `user` field. The differ reports a `return_type_changed` (soft-risk) for the affected method, plus the remediation hint pointing the spec author at the additive alternative.

If the upstream fix can't land in time, `transformSpec` is the local escape hatch — see [`transformSpec` — Pre-IR Spec Overlay](../advanced/transform-spec.md).

### Adding new patterns

Detection rules live in `detectForkedSchemas` (`src/compat/differ.ts`). To add a rule:

1. Add a heuristic that examines the existing `changes` list plus the baseline/candidate snapshots.
2. When the pattern matches, set `change.remediation` on the relevant existing change. Don't introduce a new change for the same pattern — pile remediation onto what's already classified.
3. Keep the rule scoped: it should match a recognizable upstream antipattern, not generic shape changes.
