# Compatibility Verification

oagen includes a cross-language compatibility engine that detects breaking changes, classifies their severity per-language, and enforces policy before generated SDKs ship.

## Overview

The compatibility system answers: **"will this regeneration break existing callers?"**

It works by comparing two snapshots of an SDK's public API surface — a baseline (the live SDK) and a candidate (the newly generated output) — and classifying every difference.

## Lifecycle

```
compat-extract → .oagen-compat-snapshot.json → compat-diff → report → compat-summary
```

1. **Extract** — `oagen compat-extract` runs an extractor against the live SDK and writes a `CompatSnapshot` JSON file to disk (`.oagen-compat-snapshot.json`)
2. **Diff** — `oagen compat-diff` compares a baseline snapshot (committed) against a candidate snapshot (freshly extracted from generated output), classifying each difference
3. **Enforce** — `compat-diff` exits non-zero when changes meet or exceed the fail threshold (`--fail-on`). It reads no approval: `oagen verify` reads the approvals of `compat.allow` (see [Failure Thresholds](verify-compat.md#failure-thresholds))
4. **Summary** — `oagen compat-summary` formats the JSON report as a markdown PR comment

The baseline snapshot is committed to the repository and updated on each release. The candidate snapshot is extracted in CI from the freshly generated SDK.

### CLI Commands

| Command                | Purpose                                        |
| ---------------------- | ---------------------------------------------- |
| `oagen compat-extract` | Extract a snapshot from a live SDK → JSON file |
| `oagen compat-diff`    | Diff two snapshot files → classified report    |
| `oagen compat-summary` | Format a report → markdown PR comment          |

See [CLI Reference](../cli.md) for full argument tables.

## Relation to Smoke Tests

Smoke tests verify **behavioral** correctness: does the generated SDK call the right endpoints with the right parameters? Compatibility verification checks **structural** correctness: does the generated SDK preserve the public API shape that callers depend on?

Both run during `oagen verify`. Smoke tests catch bugs. Compat checks catch breaking changes.

## Relation to Spec Diffing

`oagen diff` compares two OpenAPI specs to show what changed at the API level. Compat verification compares two SDK surfaces to show what changed at the SDK level. A spec change may or may not produce a breaking SDK change, depending on the language and how the emitter handles it.

## Key Concepts

### Classification

Every detected change gets a category and severity:

- **Breaking** — Will break existing callers (e.g., `parameter_removed`, `symbol_renamed`, `field_requiredness_increased`)
- **Soft-risk** — May affect callers depending on usage (e.g., `constructor_reordered_named_friendly`)
- **Additive** — Safe to ship (e.g., `symbol_added`, `parameter_added_optional_terminal`)

See [Compatibility IR](compatibility-ir.md) for the full category list.

### Types Callers Build

A field added to a type is additive for a caller that reads the type and breaking for one that has to build it. The snapshot keeps each field's optionality, each type's supertypes and a type alias's members, and the differ takes a type for one callers build when the parameters of a callable or of the constructor of a class lead to it. A required field such a type gains, and an optional one it makes required, is a breaking `field_requiredness_increased`; an optional field, and any field on a type that is only returned, stays an additive `symbol_added`. So does a field the parameter leaves out: `create(options: Omit<Owner, 'ownerId'>)` takes no `ownerId`, a `Pick` takes only the fields it lists, and a `Partial` requires none.

A model that callers build with a constructor has that constructor in the snapshot, where the extractor records it: a Kotlin data class, a Python dataclass, a Swift struct with a public `init`, a PHP class with promoted properties. `compat-diff` compares its parameters as it compares the parameters of a method. A parameter without a default that the constructor gains is a breaking `parameter_requiredness_increased`, also on a type that is only returned: `Pet(id, name)` no longer compiles. A parameter with a default that is added at the end is additive, and a parameter that moves is breaking or soft-risk by the language policy. One change of a member is one report: where the field already has the breaking row, the constructor adds none. See [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members), "The constructor of a model".

The reverse holds for a field that goes away. A required field that becomes optional (`name: string` → `name?: string`) takes nothing from a caller that builds the type and breaks one that reads it: `(await pets.get()).name.length` no longer compiles under `strict`. Where the snapshot shows the type being handed to callers (a callable returns it, a class's property has it, a callback the SDK takes is handed it, or one of those is built from it), that field is a breaking `field_type_changed`, as the same edit is when it is written into the type (`name: string | undefined`) or on a class property. On a type callers only build, and on one the snapshot shows no reader of, it is not reported. See [Compatibility IR → Change Categories](compatibility-ir.md#change-categories).

A field or a return retyped to a type that declares it extends the old one (`DetailedErrorBody extends ErrorBody`) is soft-risk: every value of the new type is still a value of the old. Not when the retype also makes the value optional or nullable, which a reader of it has to handle, nor, on a field callers supply, when the subtype asks them for more than the old type did (below): see [Compatibility Policy → A retype that also changes when the value may be absent](compatibility-policy.md#a-retype-that-also-changes-when-the-value-may-be-absent).

A field of a type callers build is asked one thing more before a schema fork, a rename or a declared subtype is credited for its retype: the new type has to take what callers supply for the old one. `CreatePetOptions.owner: Owner` retyped to a new `OwnerWithCode` is soft-risk when `OwnerWithCode` adds `code?: string` and breaking when it adds `code: string`, which `pets.create({ owner: { name: 'Rex' } })` does not pass. See [Compatibility Policy → A retype of a field callers supply](compatibility-policy.md#a-retype-of-a-field-callers-supply).

A value callers read is asked the matching question before a schema fork is credited for its retype: each field the new type keeps has to hand back a type the old field's type takes. `get(): Promise<Pet>` retyped to a new `PetRecord` is soft-risk when `PetRecord` keeps `name: string` and adds fields, and breaking when it keeps `name` as `string | number`, which `const name: string = pet.name` does not compile against. It is asked of a return and of a field something may read, not of a field of a type callers only build. See [Compatibility Policy → A schema fork that keeps a field under another type](compatibility-policy.md#a-schema-fork-that-keeps-a-field-under-another-type).

A parameter is asked the reverse: retyped to a type that takes every argument callers pass today, it is a soft-risk `parameter_type_narrowed`, and breaking otherwise. In TypeScript, whose types are structural, that is a type with every field of the old one and no new required field (`RequestOptions` → an interface that extends it with optional fields), or a union that kept every member (`string` → `string | number`). Where a parameter's type is a class, it is a supertype the old class declares. See [Compatibility Policy → A parameter retyped to a type that takes every old argument](compatibility-policy.md#a-parameter-retyped-to-a-type-that-takes-every-old-argument).

See [Compatibility IR → Types and Their Members](compatibility-ir.md#types-and-their-members) for what each extractor records.

### Language Policy

The same conceptual change has different severity in different languages. A parameter rename is breaking in PHP (named arguments) but soft-risk in Go (positional only). Language policy is defined by `CompatPolicyHints` with built-in defaults for all 9 supported languages.

See [Compatibility Policy](compatibility-policy.md) for details.

### Concept-First Approvals

When a breaking change is intentional, it can be approved in `oagen.config.ts`. Approvals are concept-first: one approval targets one symbol and one change category, optionally scoped to specific languages.

See [Compatibility Policy](compatibility-policy.md) for the approval schema.

### Provenance

Each classified change includes a provenance bucket explaining where the drift came from:

- `spec_shape_change` — The spec changed
- `emitter_template_change` — The emitter template changed
- `normalization_change` — Naming normalization produced different output
- `unknown` — Source of drift not determined

### Remediation Hints

When a change matches a recognized upstream antipattern (e.g. forking a new schema instead of extending the existing one), the differ attaches a `remediation` string to the classified change. The hint surfaces in both the machine-readable report and the human-readable summary, telling the spec author how to make the change non-breaking. A schema fork is also reported as soft-risk instead of breaking, and its two types are found by name through whatever optional or nullable spelling the language puts around them (`X | undefined`, `X | None`, `?X`). The spellings have to say the same on both sides: a retype that also makes the value optional or nullable (`ErrorBody` → `ErrorBodyWithCode | undefined`, or `failure: ErrorBody` → `failure?: ErrorBodyWithCode` on an interface callers are handed) is more than a change of name, breaks the code that reads the value, and stays breaking. A field of a type callers only build has no reader, and keeps the downgrade when it becomes optional. The fork of a field callers supply to a type that requires more of them than the old one did breaks the code that writes the value: it stays breaking as well, and gets no hint. So does a fork whose new type keeps a field under a type the old field's type does not take (`name: string` kept as `name: string | number`), on a value something reads: the code that reads the field no longer compiles.

See [Compatibility Policy → Remediation Hints](compatibility-policy.md#remediation-hints) for the list of detected patterns and how to add new ones.

## Further Reading

- [CLI Reference](../cli.md) — `compat-extract`, `compat-diff`, `compat-summary` argument tables
- [Compatibility IR](compatibility-ir.md) — Types, categories, parameters, `extractSnapshot()`
- [Compatibility Policy](compatibility-policy.md) — Config, approvals, language defaults
- [Manifest Schema](manifest-schema.md) — `.oagen-manifest.json` format
- [Verify Compat](verify-compat.md) — CI workflows, reports, GitHub Actions example
