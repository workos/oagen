# Emitter Contract

Source: `src/engine/types.ts`

If you want the smallest possible implementation first, start with [Minimal Emitter](../core/minimal-emitter.md). This document is the full contract reference.

## Interface

Every language emitter must implement the `Emitter` interface:

```typescript
interface Emitter {
  language: string;

  generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[];
  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[];
  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[];
  generateClient(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[];
  generateErrors(ctx: EmitterContext): GeneratedFile[];
  generateTypeSignatures?(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[];
  generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[];
  buildOperationsMap?(spec: ApiSpec, ctx: EmitterContext): OperationsMap;
  fileHeader(): string;
  formatCommand?(targetDir: string): FormatCommand | null;
}
```

`formatCommand` is optional. The engine calls it after it writes the files of a run: one time with the `--output` directory, and one time with the `--target` directory when the run has one. The engine then runs the returned command on each file that the run wrote or merged in that directory, with the absolute paths of the files after `args`. In `--target`, it also runs the command on each generated file that did not change. When a directory has no such file, the engine does not call the method for it. Return `null` for no format step. A dry run has no format step.

```typescript
interface FormatCommand {
  cmd: string; // The executable to run ("npx", "gofmt", "bundle")
  args: string[]; // The arguments before the file list
  batchSize?: number; // Max files for each call (default: 100)
}
```

## GeneratedFile

```typescript
interface GeneratedFile {
  path: string; // Relative path within output directory
  content: string; // File content (header prepended by orchestrator)
  skipIfExists?: boolean; // Don't overwrite if file already exists on disk (defaults to false)
  headerPlacement?: "prepend" | "skip"; // How to handle the file header (default: 'prepend')
  integrateTarget?: boolean; // When false, exclude from --target integration (default: true)
  overwriteExisting?: boolean; // When true, overwrite an existing file instead of merging (default: false)
}
```

### One file for each path

Return one entry for each path. The writer applies each entry to the file that the entry before it made. Thus the second entry of a path meets the file of the first entry, and the writer treats that file as a file of an earlier run. For two entries with one path and two contents, the file is not always the first entry:

- With no write option, in a language with no grammar, the file is the first entry.
- With `overwriteExisting`, the file is the last entry.
- A `.json` file is a deep merge of the entries.
- In a language with a grammar, the file is an AST merge: it holds the symbols of each entry.
- With `skipIfExists` on the second entry, the file is the first entry.

The engine checks the list of a run before a write. `oagen generate`, `oagen generate --dry-run` and the retry of `oagen verify` get the same check. It compares the paths as the writer resolves them, so `types/Pet.ts`, `./types/Pet.ts` and `types/x/../Pet.ts` are one path. With `--target`, it also checks the list of the target pass, which removes the `<language>/` prefix of a path.

- **Entries that are the same file.** They have one path, the same content with its header, and the same write options (`skipIfExists`, `overwriteExisting`, `integrateTarget`). The engine keeps the first entry, and it gives no message. An emitter can thus return a shared fixture one time for each test that reads it. When such entries spell the path differently (`a.json` and `./a.json`), the engine keeps the first entry of each spelling, because the manifest records the spelling. With `--target`, the engine also keeps each entry of a path of the target whose entries are not the same file, because the writer of the target applies each of them in turn.
- **Entries that are not the same file.** The engine prints one warning for the path. The warning names the path, the first entry and the first entry that differs from it. Each entry has the name of the method that returned it and its place in the result of that method. The run does not stop, and the writer gets each entry, as before.

```
[oagen] Warning: generateModels[0] and generateClient[0] return one path, "types/Pet.ts", with different content. 2 files of the run have this path. The writer applies each one in turn, thus the file on the disk can be the first, the last or a merge of them. Return one file for each path.
```

The check does not ask the disk. Two names that differ only in the case of a letter are two paths for the check, also on a disk that makes one file of them.

## EmitterContext

Every generator method receives an `EmitterContext`:

```typescript
interface EmitterContext {
  namespace: string; // snake_case namespace for file paths
  namespacePascal: string; // PascalCase namespace for code identifiers
  spec: ApiSpec; // The IR spec of the run, with the models and the enums that the run writes
  outputDir?: string; // Output directory path
  apiSurface?: ApiSurface; // Baseline API surface (when --api-surface is provided)
  overlayLookup?: OverlayLookup; // Name preservation overlay (when --api-surface is provided)
  resolvedOperations?: ResolvedOperation[]; // Method name and mount target of each operation
  modelHints?: Record<string, string>; // `modelHints` of the config: IR model name → IR service name
  emitterOptions?: Record<string, unknown>; // `emitterOptions` of the config for the language of this emitter
  publicClient?: boolean; // `true` in a --public-client run
  targetDir?: string; // The --target directory, as given (when --target is provided)
  scopedServices?: Set<string>; // The selection of a --services run: service names after `mountRules`
  presentServiceKeys?: Set<string>; // --services run: keys of the services that the previous manifest lists
  scopedModelNames?: Set<string>; // --services run: the models that the selected services reach
  scopedEnumNames?: Set<string>; // --services run: the enums that the selected services reach
  priorTargetManifestPaths?: Set<string>; // Paths of the files that the previous run wrote
}
```

`spec` holds the models and the enums that the run writes, and no other. The engine writes a type when an operation or a webhook of the run reaches it. A full run also writes each discriminated model. Without `--services`, `spec.models` and `spec.enums` are the lists that `generateModels` and `generateEnums` get. The spec of `generateClient`, `generateTypeSignatures`, `generateTests` and `buildOperationsMap` holds the same types. A `--services` run gets the spec of the run with no selection, and the two lists hold a part of its types.

For example, `GET /pets` returns `Pet`, and no operation reads the component `Orphan`: `spec.models` holds `Pet` only. In a `--public-client` run, `spec` holds no type that only a confidential operation reaches. Thus an emitter can read `spec.models` and `spec.enums` to name a type or to write an index. In a run with no `--services` selection, each type that the emitter finds there is in the list of `generateModels` or of `generateEnums`.

## Overlay Integration

When a user passes `--api-surface` to `oagen generate`, the engine builds an `OverlayLookup` and passes it to emitters via `ctx.overlayLookup`. Emitters should check the overlay before generating default names to preserve backwards compatibility with an existing SDK.

**When it's present:** The user has an existing live SDK and wants the generated output to preserve its public API (method names, type names, exports).

**How emitters should use it:**

1. **Method names:** Before generating a method name, check `methodByOperation` using the HTTP key:

   ```typescript
   const httpKey = `${op.httpMethod.toUpperCase()} ${op.path}`;
   const existing = ctx.overlayLookup?.methodByOperation.get(httpKey);
   if (existing) {
     // Use existing.methodName instead of generating a new name
   }
   ```

2. **Type names:** Check `interfaceByName` and `typeAliasByName` for existing names before applying naming conventions.

3. **Barrel exports:** Check `requiredExports` to ensure all expected symbols are re-exported.

**`OverlayLookup` fields:**

| Field               | Type                         | Purpose                                                                 |
| ------------------- | ---------------------------- | ----------------------------------------------------------------------- |
| `methodByOperation` | `Map<string, MethodOverlay>` | HTTP key → existing method info (name, params)                          |
| `httpKeyByMethod`   | `Map<string, string>`        | Reverse map: "Class.method" → HTTP key                                  |
| `interfaceByName`   | `Map<string, string>`        | IR interface name → existing interface name                             |
| `typeAliasByName`   | `Map<string, string>`        | IR type alias name → existing type alias name                           |
| `requiredExports`   | `Map<string, Set<string>>`   | Barrel file path → symbols that must be exported                        |
| `modelNameByIR`     | `Map<string, string>`        | IR model name → SDK interface name (auto-inferred from field structure) |
| `fileBySymbol`      | `Map<string, string>`        | IR symbol name → relative file path in the live SDK                     |

The `httpKeyByMethod` reverse map is only populated when an `operations` map is present in `.oagen-manifest.json`. Without it, method-level violations cannot be auto-patched in the self-correcting loop. Emitters that support compat verification should implement `buildOperationsMap`.

## Optional Context Fields

`namespace`, `namespacePascal` and `spec` are always there. Each other field of `EmitterContext` is optional. The engine sets it from the options of the run and from the config. A caller that builds a context itself, such as a test, can omit each of them. The table shows when the engine sets a field.

| Field                      | Set                                                          | Value                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outputDir`                | In each run                                                  | The value of `--output`, as given.                                                                                                                                                                                                                                                                                                                                                                  |
| `apiSurface`               | With `--api-surface`, unless the run has `--no-compat-check` | The API surface of the existing SDK, from the file of `--api-surface`.                                                                                                                                                                                                                                                                                                                              |
| `overlayLookup`            | With `--api-surface`, unless the run has `--no-compat-check` | The names that the existing SDK has. See [Overlay Integration](#overlay-integration).                                                                                                                                                                                                                                                                                                               |
| `resolvedOperations`       | In each run                                                  | One entry for each operation of `spec`: the operation, its service, the method name in snake_case (`methodName`), the mount target (`mountOn`), the wrappers of a `split` hint, and the `defaults`, `inferFromClient` and `urlBuilder` values of its hint. Take each method name from this list, so that each SDK has the same names. See [Operation Resolution](ir-types.md#operation-resolution). |
| `modelHints`               | When the config has `modelHints`                             | The `modelHints` of the config. Give them to `assignModelsToServices`, so that each model with a hint goes to its service.                                                                                                                                                                                                                                                                          |
| `emitterOptions`           | When the config has `emitterOptions` for the language        | The options of the language of this emitter, and no other.                                                                                                                                                                                                                                                                                                                                          |
| `publicClient`             | In a `--public-client` run                                   | `true`. In each other run, the field is `false` or absent. The emitter gets the public-client surface and needs no filter of its own. With this field, an emitter can change what it says about credentials, such as a test that asserts an API key. See [Public-Client Generation](../advanced/public-client.md).                                                                                  |
| `targetDir`                | With `--target`                                              | The value of `--target`, as given.                                                                                                                                                                                                                                                                                                                                                                  |
| `scopedServices`           | In a `--services` run                                        | The selected services, by their names after `mountRules`. Write the resource file and the test file of a service only when this set holds its mount target. Write the shared files, such as the client and the index files, for each service that the method gets.                                                                                                                                  |
| `presentServiceKeys`       | In a `--services` run                                        | The services that the manifest of the previous run lists, as keys in lower case with no separator (`multifactorauth`). The engine reads this set to find the services that the SDK has already.                                                                                                                                                                                                     |
| `scopedModelNames`         | In a `--services` run                                        | The names of the models that the selected services reach. Write the file of a model only when this set holds its name. Keep each model that `generateModels` gets in the index files.                                                                                                                                                                                                               |
| `scopedEnumNames`          | In a `--services` run                                        | The names of the enums that the selected services reach. Write the file of an enum only when this set holds its name. Keep each enum that `generateEnums` gets in the index files.                                                                                                                                                                                                                  |
| `priorTargetManifestPaths` | When the previous run left a manifest                        | The paths of the files that the previous run wrote, relative to its directory. They come from the `.oagen-manifest.json` of `--target`, or from that of `--output` when `--target` has none. The emitter can overwrite a file of this set. A file that is not in the set can be the work of a person. A `--no-prune` run without `--services` does not read the manifest.                           |

## Rules

1. **Pure functions** — Generator methods receive IR nodes and return `GeneratedFile[]`. No I/O, no side effects, no network calls.

2. **Empty input = empty output** — If `models` is `[]`, `generateModels` must return `[]` without errors.

3. **Namespace threading** — All generated code must use `ctx.namespace` (snake_case) for file paths and `ctx.namespacePascal` for code identifiers.

4. **Tests include fixtures** — `generateTests` should internally call fixture generation and return both test files and fixture files in the combined `GeneratedFile[]`.

5. **Inapplicable methods return `[]`** — If a language doesn't need type signature files, `generateTypeSignatures` returns `[]`. Optional methods like `buildOperationsMap` can simply be omitted.

6. **Composable generators** — Interface methods can compose multiple internal generators when a language needs them.

## New IR Variants for Emitters

Emitters should handle these additional variants introduced for open-source readiness:

- **Auth:** `'cookie'` in the `apiKey` auth scheme `in` field; the `openIdConnect` (with `openIdConnectUrl`), `mutualTLS` and `http` (any HTTP scheme other than `basic` and `bearer`, with `scheme` as written — compare it with `foldHttpAuthScheme`) kinds of `AuthScheme`, beside `basic`, `bearer`, `apiKey` and `oauth2`, so every well-formed scheme a requirement names is in `spec.auth`. End a `switch` over `kind` in a `never` check such as `assertNever`; see [AuthScheme](ir-types.md#authscheme)
- **Pagination:** `'page'` strategy for page-number pagination — send `pageStart` first and advance `param` by one per request — next to `'link-header'` for RFC 5988 Link header pagination; optional `endOfIteration` (`{ kind: 'hasMore' | 'totalPages' | 'totalCount', path }`) naming the response field that ends the iteration, whatever the strategy (`hasMore === false`; pages fetched so far `>= totalPages` — `page - pageStart + 1` under `page`, `floor(offset / limit) + 1` under `offset`, the number of requests made under `cursor`; items received `>= totalCount`), in addition to the empty-page stop every strategy has; `dataPath` may be `undefined` (meaning the response IS the data)
- **Encoding:** `'form-urlencoded'` for `application/x-www-form-urlencoded` request bodies; every request body media type is matched by essence (parameters and case aside), and a concrete `+json` media type is `'json'`
- **HTTP methods:** `head`, `options`, `trace` — HEAD returns no body, OPTIONS/TRACE are informational
- **Cookie params:** Optional `cookieParams` array on operations that use cookie parameters
- **Content parameters:** Optional `contentType: string` on `Parameter` — the `content` key a `content`-declared parameter's value is serialized under, as written (`application/json`, `application/json; charset=utf-8`), present exactly when the parameter is declared with `content` and the map is read; serialize such a value in that media type (JSON-encode an `application/json` or `+json` value) instead of by `style`/`explode`. Optional `contentTypes: string[]` beside it lists every media type the `content` map declares, as written, read or not: a map none of whose media types is read keeps its media type there, and its value, a string, is sent as written
- **Declared tags:** Optional `tags: DocumentTag[]` on `ApiSpec` — the tags that the document declares in its top-level `tags`, one entry for each service name, present only when the document declares a tag with a name. Each entry has the `name` as written, the `serviceName` that the tag gives, and the `description` and `externalDocs` of the tag when it has them. A resource class that groups operations from two or more services takes its doc comment from the entry with `serviceName` equal to the name of the class, and prints a generic heading when no entry has that name. See [DocumentTag](ir-types.md#documenttag).
- **Webhooks:** Optional `webhooks: Webhook[]` on `ApiSpec` — the document's top-level `webhooks` map (OpenAPI 3.1), one entry per HTTP method of each key, present only when the document declares at least one. A webhook is not an SDK method: it has no path, belongs to no `Service` and gets no resolved operation name. Each carries the payload (`requestBody`, with `requestBodyEncoding`, `requestBodyContentType`, `requestBodyDescription` and the `requestBodyContentTypes` / `requestBodyContents` lists read as an operation's are, and `requestBodyRequired` present, and `true`, only when the payload is required and, as on an operation, declares at least one media type), the `headerParams`, `queryParams` and `cookieParams` the request carries, the `responses` the sender expects back, and `summary`, `description`, `externalDocs`, `deprecated`, `tags` and `security` as an operation has them; generate a payload type (the model is already in `spec.models`) or a typed handler per event, keyed by `name` + `httpMethod`
- **Callbacks:** Optional `callbacks: Callback[]` on `Operation` and on `Webhook` — the Operation Object's `callbacks` map (OpenAPI 3.x), one entry per HTTP method of each path item under each runtime expression of each key, in document order, present only when the operation declares at least one readable callback. A `Callback` is a `Webhook` with the key as `name` and the runtime expression as `expression` (`{$request.body#/callbackUrl}`; a callback has no fixed path), every other field read exactly as a webhook's, and a callback operation's own callbacks nested under `callbacks` again. It is not an SDK method: generate a payload type (the model is already in `spec.models`, named from the owner's stem and the key — `CreatePetPetAdoptedPayload` — or, for a callback that reads the operation a `webhooks` entry reads under its stem, the webhook's own model, one model both reference — and assigned to the operation's service) or a typed handler per callback beside the operation that registers it, keyed by `name` + `expression` + `httpMethod`
- **Named unions:** Optional `variants: TypeRef[]` and `compositionKind: 'oneOf' | 'anyOf'` on `Model` (present together) for a component schema that is itself a `oneOf`/`anyOf`: emit such a model as a union of `variants`, not as a data class — `fields` holds only the inline variants' properties merged as optional fields. `discriminator` is set on a named union that is discriminated — a `oneOf` or `anyOf` with an explicit `discriminator:` keyword, or a `oneOf` without the keyword whose variants are all nameable and pin distinct string constants on one property; an `anyOf` is never discriminated implicitly — as it is on an allOf+oneOf dispatcher, so an emitter that keys dispatchers on it emits one for such a union too; its `mapping` values are IR model names. A `$ref` to a named union that admits `null` resolves to `nullable<model>`
- **Inheritance:** Optional `bases: TypeRef[]` on `Model` and `inheritedFrom: TypeRef` on `Field` (#591) for a model built from an `allOf` that names components — a component schema composed with `allOf`, or an `allOf` written inline at a field, a body, array items, map values, a union variant, a parameter, a header or a webhook payload, read by the same rules (#755: `getPet`'s `400` body `allOf: [{ $ref: PetError }, { properties: { code } }]` is `GetPetError400` with `bases: [PetError]` and `message` carrying `inheritedFrom: PetError`, so an error class written for it can be a `PetError`): `bases` names them, one `model` reference per `$ref` member in document order (`Pet: { allOf: [{ $ref: Animal }], properties: { nickname } }` has `bases: [Animal]`; each model names only its direct bases, so with `Animal: { allOf: [{ $ref: Living }] }` `Animal.bases` is `[Living]` and `Pet.bases` stays `[Animal]`), and a field taken from a base unchanged — its declaration the base's as written, required only as the base requires it — carries that base as `inheritedFrom`, while a field the model declares or changes (its type, `required`, `description` or any other key) carries none. `fields` stays complete and in order, so an emitter that reads neither key emits the model it always did; one that reads them may write `interface Pet extends Animal { nickname?: string }` or `Animal & { nickname?: string }`, leaving out the fields whose `inheritedFrom` names a base, and must import or reference the base itself (`collectFieldDependencies` does not list it; reachability does, so the base is emitted). The parser's last pass keeps a base only while every field it ends with is on the model either with that base's declaration or as a declaration of the model's own that fits it (#681): one that admits no value the base's does not — the field required wherever the base requires it, its type the base's or within it (a pinned value or an enum under an enum that lists its values or under their primitive, `integer` under `number`, a non-nullable type under a nullable one, a union when every variant fits and a type under a union when it fits one variant, a map by its values, an array of the same items, a model under a model it carries every field of, anything under an untyped schema), its limits at least as tight — while its text, flags, default, examples and extensions are its own to override, and whatever the IR cannot tell (a `format` under none, an enum's values under a `pattern` it does not repeat) is no fit. So the model is its own fields plus its bases', `interface Pet extends Animal { … }` compiles, and either spelling types every field as `fields` does: `Pet: { allOf: [{ $ref: Animal }], required: [name], properties: { name: { type: 'string', enum: [rex, max] } } }` over `Animal { name?: string }` keeps `Animal` and writes `name: PetName` itself, while `Pet: { allOf: [{ $ref: Animal }], properties: { species: { type: 'string' } } }` over `Animal { name?: string, species?: enum [cat, dog] }` is a `Pet` with no `bases` and `name` its own (`interface Pet extends Animal { species?: string }` does not compile, and `Animal & { species?: string }` types `species` as the enum), as is one that declares `name` nullable over an `Animal` requiring a non-nullable `name`. A field typed by a named union of one variant is read through that variant (#793): `tag: { $ref: NullableTagOutput }` over `Pet.tag: Tag | null` keeps `Pet` for `NullableTagOutput: { anyOf: [{ $ref: TagOutput }, { type: 'null' }] }`, as for its type-list spelling. A union component of one variant has no `fields` of its own when its variant is a `$ref`, so write it from `variants`. An emitter that writes it from its empty `fields` gets a kept base that does not compile (TS2430). The fit is read by the values a type admits, as those two spellings are typed, and is checked for no other (#713): a parent class in a language whose member types are nominal (Java, C#, Kotlin, Swift, PHP) takes an override only with the member's own type, or with a subtype of it where the language has covariant overrides, and `Pet: { allOf: [{ $ref: Animal }], properties: { weight: { type: 'integer' } } }` over `Animal { weight?: number }` keeps `Animal`, as an enum or a pinned value over a `string` does, though a getter returning `Long` cannot override one returning `Double` and an enum is no `String`. Such a field is not marked — like one the model adds, it carries no `inheritedFrom` — so an emitter that writes a parent class looks up each field without `inheritedFrom` by `name` among the `fields` of each base's model (complete, so what the base inherits in turn is among them), compares the two as its language types them and, where the override would be rejected, either leaves that base out for the model, writing the fields whose `inheritedFrom` names it as an emitter that reads neither key does, or types the member as the base does — the base's declaration admits every value the model's does — and gives up what the model's narrows (the tighter type, a nested model's further fields). Two bases declaring one property differently keep only those whose declaration the model's field is, or fits, the others' fields the model's own: `Pet: { allOf: [{ $ref: Tagged }, { $ref: Kinded }] }` with `Tagged.tag: string` and `Kinded.tag: enum [cat, dog]` is `Pet` on `Tagged` alone with `kind` its own, with or without `required: [tag]` on `Pet`. A base that is a named union or a dispatcher stays only while one of its variants agrees with the model on every field the two share and every such field is agreed by a variant that declares it: restating one variant's pinned, required `kind` keeps `Shape`, and `kind: { type: 'string' }` over variants that pin `kind` does not (`Shape & { kind?: string }` types `kind` as `'cat' | 'dog'`). The rule in full: [IR Types](ir-types.md#named-unions). Never set on a dispatcher's variant models. An inherited field's `type` is still built under the inheriting model's name (`PetMeta` for an inline object `Animal.meta` declares, the same shape as `AnimalMeta`) on a component's model and on the model of an exact `2xx` status code's body that is itself the `allOf` — the body `Operation.response` or a `successResponses` entry's `type` is read from (`ListPetsResponseMeta` for the `200`, `ListPetsResponse202Meta` for a `202`) — and is the base's own (`AnimalMeta`) on every other model built from an inline `allOf`, which copies the component's field: a range's or `default`'s body, the body of a `3xx` or an error status code, a second media type's, a `2xx` body that only reaches the `allOf` through a `null` variant or a union's, array items, a field, a request body, a parameter, a header, a webhook or callback payload
- **Type constraints:** Optional `constraints: Constraints` on every `primitive`, `literal`, `array`, `map` and `union` `TypeRef` — the validation keywords of the schema the type was built from, read as a field's are, so a field's or parameter's `constraints` equal its type's (under a `nullable` wrapper) and the limits of an array's `items`, a union's variants and a map's values are on those types alone (#545). A `model` or `enum` reference carries none, nor does `nullable` (its `inner` does); a union built from a type list carries the schema's keywords and its variants none. Read them to type a variant or an item precisely (a string with `pattern: '^pet_'` as `` `pet_${string}` ``), document its form or check it before sending; a type without the key has no limit (see [Type constraints](ir-types.md#type-constraints))
- **Extensions:** Optional `extensions: Record<string, unknown>` on `Operation`, `Model`, `Field` and `Enum` — the `x-*` keys of the object the node was built from, each under the key as written with its value verbatim, less the keys the parser reads into typed fields (an Operation Object's `x-pagination`, `x-oagen-async`, `x-mutually-exclusive-parameter-groups` and `x-mutually-exclusive-body-groups`; a Schema Object's `x-enum-descriptions` and `x-enumDescriptions`), present only when at least one key remains. Read the keys the SDK knows (`x-idempotent: true` on a `POST` that is safe to retry, `x-since` for an `@since` tag); the values come from the document unvalidated, so escape one before writing it into generated source, as a `description` is escaped. No other node carries them (see [Extensions](ir-types.md#extensions))
- **Enum descriptions:** Optional `description: string` on `Enum` — the enum schema's own `description`, a component enum's or the inline schema's an enum was lifted from, present only with non-whitespace content; emit it as the enum's doc comment
- **Servers:** Optional `servers: ServerEntry[]` on `ApiSpec` alongside `baseUrl`. Each entry keeps its URL template and, when declared, its `variables` (`default`, `enum`, `description`); `baseUrl` already has the defaults filled in, and `resolveServerUrl` from `@workos/oagen` does the same for any other entry
- **Operation servers:** Optional `servers: ServerEntry[]` on `Operation` (same shape), present only when the operation's own `servers`, else its Path Item's, differ from the document's; an operation without the key inherits `ApiSpec.servers`, so the servers a request goes to are `op.servers ?? spec.servers`
- **Multiple responses:** Optional `successResponses: SuccessResponse[]` on `Operation`: one entry per declared 2xx and 3xx response, set only when more than one is declared, counting both together (`200` + `302` sets it; a lone `200` does not). A 3xx entry's `type` is `unknown`. `response` stays the primary response: the lowest declared code whose type is not `unknown` (the lowest 2xx with a typed body), else the lowest declared code
- **Response headers:** Optional `responseHeaders: ResponseHeader[]` on `Operation` (the primary response's headers) and `headers: ResponseHeader[]` on each `SuccessResponse` / `ErrorResponse`, present only when the spec declares at least one
- **Response descriptions:** Optional `responseDescription: string` on `Operation` (the primary response's description, e.g. for a `@returns` tag) and `description: string` on each `SuccessResponse` / `ErrorResponse`, present only when the spec declares one with non-whitespace content
- **Primary response status code:** Optional `responseStatusCode: number` on `Operation`: the status code of the response `response` was read from (`200`, a lone `302`, a POST's `200`), present exactly when the operation declares at least one 2xx or 3xx response
- **Request body required:** Optional `requestBodyRequired: boolean` on `Operation`, present exactly when `requestBodyContentTypes` is — a body carried in `requestBodyContents` alone has it too, so it does not imply `requestBody`; `false` when the spec omits the flag (the OpenAPI default)
- **Request body description:** Optional `requestBodyDescription: string` on `Operation` and `Webhook` — the Request Body Object's own `description` (after a `components/requestBodies` `$ref` is resolved), else the `description` written on the schema `requestBody` was read from (a `$ref` not followed) — present only when one of the two has non-whitespace content, e.g. for the body argument's doc tag; an inline object body's model carries its schema's `description` as any other inline model does
- **Request body content types:** Optional `requestBodyContentType: string` on `Operation` and `Webhook` — the essence of the media type `requestBody` was read from (`application/merge-patch+json`; `application/json` for `application/json; charset=utf-8`), set exactly when `requestBody` is: send it as the `Content-Type`, producing parameters such as a multipart boundary yourself — and optional `requestBodyContentTypes: string[]` / `requestBodyContents: RequestBodyContent[]` on both (every media type the body declares, verbatim and in document order, with a type per media type; the entry for the picked media type shares `requestBody`'s type), present only when the body declares at least one media type; `requestBody` is the fixed-order pick
- **Request body content entries:** Optional `description: string` on each `RequestBodyContent` — the doc text that the body has when the document declares that media type alone: the Request Body Object's own `description`, else the `description` on the schema of that media type, read as `requestBodyDescription` is, and only for a media type the parser reads as `requestBody`; the entry for the picked media type has the text of `requestBodyDescription`. Print it for a body argument of one media type. Optional `untypedSchema: true` on an entry that declares a schema whose type is `unknown` (`{}`): an entry without a schema is `unknown` too, and the pick reads a JSON or form entry only with a schema
- **Deprecation:** Optional `deprecated: boolean` on `Operation`, `Parameter`, `ResponseHeader`, `Field`, `Model` and `Enum`, each read from its own source: `Operation` from the Operation Object's own keyword; `Parameter` from any of the Parameter Object (after a `components.parameters` `$ref` is resolved), its inline `schema` and the component schema its `schema.$ref` points at — deprecated when any of the three says `deprecated: true`, so a `false` on one level does not stop a `true` on another; `ResponseHeader` from either of the Header Object (after a `components/headers` `$ref` is resolved) and the schema that types it, a keyword written beside a `$ref` included, while the model or enum a bare `$ref` names keeps its own; `Field` from the property schema itself, a keyword written beside a `$ref` included, while the referenced model keeps its own and an `allOf` member's is not read — except that a bare `$ref` to an array or primitive component, which has no model to keep the flag, deprecates the field when the component, or an alias the reference passes, says `deprecated: true` (and one to an alias of an enum component when an alias says so, the enum keeping its own flag), as the field takes that component's `description`, `externalDocs`, `extensions`, `example`, limits, `readOnly`, `writeOnly` and `default`; `Model` from the schema the model was built from — a component's own top-level keyword, or the inline schema an inline model is materialized from — never an `allOf` member's; `Enum` from the component enum schema's own top-level keyword, while an inline enum lifted into `spec.enums` carries no flag of its own: the field, parameter or header that declares it carries `deprecated`. At every site the parser tests `=== true`: a `false`, absent or non-boolean keyword (`"yes"`, `1`) leaves the key absent, so the IR never carries anything but a literal `true` and `if (node.deprecated)` is the whole check. Emit the language's deprecation marker on the generated symbol (a `@deprecated` doc tag, `[Obsolete]`, `#[deprecated]`, a runtime warning where the language has no annotation). `EnumValue.deprecated` is present, and `true`, when the enum is declared as a `oneOf`/`anyOf` of `const` schemas and the value's own member says `deprecated: true` — the OAS 3.1 spelling for deprecating one value; a plain `enum:` list has no per-value keyword, so its values never carry it. Emit the same deprecation marker on that member alone
- **Response content types:** Optional `responseContentTypes: string[]` and `responseContents: ResponseContent[]` on `Operation` (the primary response's media types, verbatim and in document order, with a type per media type) and `contentTypes` / `contents` on each `SuccessResponse` / `ErrorResponse`, present only when the response declares at least one media type (an error carries them only when they add to its `type`); `response` is the fixed-order pick
- **Fallback responses:** Optional `defaultResponse: DefaultResponse` (the `default` response) and `rangeResponses: RangeResponse[]` (`1XX`–`5XX`) on `Operation`, present only when the spec declares them, each with its own `type`, `headers`, `description` and — in the shape a `SuccessResponse` carries them — `contentTypes` / `contents`; resolve a status as the explicit entry, then its range, then `defaultResponse`. Neither feeds `response` or `errors`: `defaultResponse.type` types the errors an operation does not list, and the `2XX` range's `type`, then `defaultResponse.type`, is the success body of an operation that declares no explicit 2xx (`response` is `unknown` there)
- **Idempotency:** `injectIdempotencyKey` is spec-driven: `true` exactly when the operation declares an `Idempotency-Key` header parameter (the name compared case-insensitively), which is then left out of `headerParams` — the SDK injects the header rather than typing it as an argument — so its `description`, `required` flag and schema do not reach the IR
- **Async marker:** Optional `async` on `Operation` — the Operation Object's `x-oagen-async` extension, carried as the document writes it, with no test or coercion of the value: `x-oagen-async: true` arrives as `true` and `'x-oagen-async': 'yes'` as the string `'yes'`, although the IR types the field as `boolean`; absent when the document declares none. Test `=== true`

## OperationPlan

Source: `src/engine/operation-plan.ts`

Emitters use `planOperation(op)` to compute an `OperationPlan` for each operation, rather than duplicating decision logic inline:

```typescript
interface OperationPlan {
  operation: Operation; // back-reference
  isDelete: boolean;
  hasBody: boolean;
  isIdempotentPost: boolean;
  pathParamsInOptions: boolean;
  isPaginated: boolean;
  responseModelName: string | null; // null = the response has no model
  paginatedItemModelName: string | null; // The model of one item of a paginated list, else null
  isModelResponse: boolean; // `responseModelName` is not null
  isArrayResponse: boolean; // The response is an unpaginated array of models
  hasQueryParams: boolean;
  isAsync: boolean; // `op.async`, or `true` when the operation has no such value
}

function planOperation(op: Operation): OperationPlan;
```

- `responseModelName` is the model that the primary response (`op.response`) names. That model is the response itself, the item type of an array, or the first model variant of a union. A nullable wrapper on the response, on the item type or on a variant does not change the name.
- `responseModelName` is `null` for each other response. Examples are a response with no body, a primitive, an enum, a literal, a map, and an array of a primitive. A map of a model, an array of arrays of a model and a union without a model variant also give `null`. Each emitter maps this to its own fallback (`'void'` in Node, `'Object'` in Ruby).
- `isModelResponse` is `true` when `responseModelName` is not `null`. It does not tell whether the primary response declares a body. A string, an enum and a map have `isModelResponse: false`, as a response with no body has. `op.responseContentTypes` tells that: it is present when the primary response declares a media type, and absent in each other case.
- `isDelete` is the HTTP method and no more. The HTTP method does not change `responseModelName` or `isModelResponse`. An emitter must test `isModelResponse` before it writes a method that returns nothing for a DELETE operation. The reference emitter (`examples/reference-emitter`) gives a DELETE method the type of the response when `isModelResponse` is `true`, and `void` when it is `false`. Thus its DELETE method returns nothing for a response body that is no model, and its GET method has the type of that body.
- `resolveResponseModelName(op)` is also exported for cases that only need the model name.

## Existing Emitters

Production emitters live in the separate `oagen-emitters` project and import types from `@workos/oagen`.

| Language               | Location                        | Notes                                      |
| ---------------------- | ------------------------------- | ------------------------------------------ |
| TypeScript (reference) | `examples/reference-emitter/`   | Ships with oagen — minimal working example |
| Ruby                   | `src/ruby/` (in oagen-emitters) | Production emitter                         |
| Node                   | `src/node/` (in oagen-emitters) | Production emitter                         |

## Adding a New Emitter

1. Create design doc at `docs/sdk-architecture/{language}.md` in the emitter project
2. Scaffold files under `src/{language}/` in the emitter project
3. Implement all `Emitter` methods
4. Export through the emitter project's plugin bundle (e.g. `src/plugin.ts`)
5. Add tests under `test/{language}/` in the emitter project

Or use: `/generate-emitter <language>`

Emitters are registered via the plugin bundle exported from the emitter package. The consumer project's `oagen.config.ts` imports the bundle and layers spec interpretation policy on top. See the [CLI Reference](../cli.md#configuration-oagenconfigts) for details.
