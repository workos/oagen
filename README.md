# oagen

oagen ([oʊweɪdd͡ʒɛn](https://ipa-reader.com/?text=o%CA%8Awe%C9%AAdd%CD%A1%CA%92%C9%9Bn)) is a framework for building custom SDK generators from OpenAPI 3.x specifications.

Its core job is narrow:

- parse an OpenAPI spec into a typed intermediate representation (IR)
- let language emitters turn that IR into files
- regenerate the SDK when the spec changes

More advanced workflows, such as preserving the public API of an existing SDK during a migration to generation, is also supported.

## Who This Is For

oagen is a fit if you:

- need more control than off-the-shelf generators give you
- want to build or maintain a custom emitter for one or more languages
- care about generated output being idiomatic for a specific SDK style

oagen is probably not a fit if you:

- just want a turnkey SDK generator with batteries included
- do not want to maintain emitter code
- do not need a reusable IR or generation framework

## Core Concept

oagen has a small core:

- **Parser**: OpenAPI 3.x -> `ApiSpec` IR
- **Emitter runtime**: `ApiSpec` -> `GeneratedFile[]`
- **Diffing**: compare spec versions and map changes to generated output

Advanced features such as API-surface extraction, compatibility overlays, smoke verification, and live-SDK integration are available, but they are optional. You can ignore them until you need them.

## Quickstart

Install the package:

```bash
npm install @workos/oagen
```

Inspect a spec:

```bash
oagen parse --spec openapi.yml
```

Create an emitter project:

```bash
oagen init --lang ruby --project ./my-emitter
cd ./my-emitter
```

Generate files with your emitter:

```bash
npm run sdk:generate -- --spec ../openapi.yml --namespace MyService
```

For the shortest end-to-end setup, see [Minimal Quickstart](docs/core/quickstart.md).

## The Core API

The default `@workos/oagen` entrypoint is intentionally focused on the framework core:

```ts
import {
  defaultSdkBehavior,
  mergeSdkBehavior,
  diffSpecs,
  generate,
  generateFiles,
  getEmitter,
  parseSpec,
  planOperation,
  registerEmitter,
  toCamelCase,
  toPascalCase,
  toSnakeCase,
} from "@workos/oagen";
import type {
  ApiSpec,
  SdkBehavior,
  Emitter,
  EmitterContext,
  GeneratedFile,
  Model,
  Enum,
  Service,
  OperationPlan,
} from "@workos/oagen";
```

Advanced compat and verification APIs are available through explicit subpaths:

```ts
import {
  buildOverlayLookup,
  patchOverlay,
  registerExtractor,
} from "@workos/oagen/compat";
import { runCompatCheck, runOverlayRetryLoop } from "@workos/oagen/verify";
```

## Building an Emitter

Bind a naming policy once with `createCasing` instead of implementing casing in
an emitter. The existing `toPascalCase` and `toCamelCase` helpers keep their
defaults and optional acronym `Set` argument.

```ts
import { createCasing } from "@workos/oagen";

const { toPascalCase, toCamelCase } = createCasing({
  acronymStyle: "two-letter",
  acronyms: new Set(["MFA", "DB"]),
  spellings: ["AcmeOS"],
});

toPascalCase("sso_profile"); // SsoProfile
toPascalCase("io_stream"); // IOStream
toCamelCase("read_io_stream"); // readIOStream
toPascalCase("acmeos_client"); // AcmeOSClient
```

`acronymStyle` accepts `capitals` (the default, `SSOProfile`), `title`
(`SsoProfile`, `IoStream`, as in Rust), or `two-letter` (`SsoProfile`,
`IOStream`, as in C# and Kotlin). `two-letter` recognizes `IO`, `IP`, `OS`,
and `UI`, plus two-letter entries in `acronyms`; ordinary words such as `By`
and `To`, and abbreviations such as `Id` and `Ok`, remain words.

`acronyms` extends `ACRONYM_SET`. `spellings` supplies canonical spellings of
whole words or compounds, taking precedence over acronym style. Both raw and
already-cased forms match, so `AcmeOSClient` stays `AcmeOSClient`, while
`AcmeOslo` stays `AcmeOslo`. Longer compounds match first. Adjacent words
match a spelling only when each break lies between its words: with `NoteBook`,
`note_book` becomes `NoteBook` and `not_ebook` stays `NotEbook`. `OAuth` and
`M2M` keep their conventional spellings unless explicitly overridden. The first
word of camelCase is always lowercase, including a canonical spelling:
`acmeosClient`, `ioStream`.

The factory also recognizes adjacent acronyms when the entire capital run is
known: `SSOJWT` stays `SSOJWT` in capitals style and becomes `SsoJwt` in title
style. An unknown run stays one word, so registering `HTTP` does not split
`HTTPS`. A spelling obeys the same rule: `AcmeOSJWT` keeps `AcmeOS`, because
`JWT` is known, but `AcmeOSXClient` becomes `AcmeOsxClient`, the same as
`acme_osx_client`. The legacy helpers keep their original splitting behavior.

Emitters are pure functions over the IR. They receive typed IR nodes and return `GeneratedFile[]`.

```ts
import type { Emitter } from "@workos/oagen";

const myEmitter: Emitter = {
  language: "go",
  generateModels: (models, ctx) => [/* ... */],
  generateEnums: (enums, ctx) => [/* ... */],
  generateResources: (services, ctx) => [/* ... */],
  generateClient: (spec, ctx) => [/* ... */],
  generateErrors: () => [],
  generateTests: () => [],
  fileHeader: () => "// Auto-generated by oagen. Do not edit.",
};
```

Start with:

- [Reference Emitter](examples/reference-emitter/) — a working TypeScript emitter with tests against a GitHub-flavored fixture spec
- [Minimal Quickstart](docs/core/quickstart.md)
- [Emitter Contract](docs/architecture/emitter-contract.md)
- [IR Type System Reference](docs/architecture/ir-types.md)

## SDK Behavior

`ApiSpec.sdk` contains language-agnostic runtime policies — retry logic, error mapping, telemetry, pagination delays, User-Agent construction, and more. The parser always sets it: `defaultSdkBehavior()`, with the `sdkBehavior` key of `oagen.config.ts` merged over it.

Emitters read policy from `ctx.spec.sdk` instead of hardcoding values:

```ts
function generateHttpClient(ctx: EmitterContext) {
  const sdk = ctx.spec.sdk;
  const retryCodes = sdk.retry.retryableStatusCodes; // [429, 500, 502, 503, 504]
  const maxRetries = sdk.retry.maxRetries; // 3
  const backoff = sdk.retry.backoff; // { initialDelay: 1, multiplier: 2, maxDelay: 30, jitterFactor: 0.5 }
  // ...generate code using these values
}
```

Override defaults per-SDK via `oagen.config.ts`:

```ts
// oagen.config.ts — Python SDK overrides
export default {
  sdkBehavior: {
    retry: { backoff: { initialDelay: 0.5, maxDelay: 8.0 } },
    timeout: {
      defaultTimeoutSeconds: 30,
      timeoutEnvVar: "SDK_REQUEST_TIMEOUT",
    },
    pagination: { autoPageDelayMs: 0 },
  },
};
```

The parser merges the key over the defaults. An object merges key by key: the example keeps the `multiplier` and the `jitterFactor` of `retry.backoff`. An array, a string, a number or a boolean replaces the default. Each command that parses a spec reads the key. An override that is not valid stops the command with a `ConfigError` that names the key: a key that no policy has (`retry: { maxRetry: 5 }`), or a value that does not have the type of the key (`timeout: 30`).

One config gives one policy. For a different policy in each language, use one config file for each language (`--config`).

See [`src/ir/sdk-behavior.ts`](src/ir/sdk-behavior.ts) for all interfaces and default values.

## Operation Resolution

`resolveOperations(spec, hints?, mountRules?, operationNaming?)` derives method names and mount targets for every operation in the spec. The algorithm produces a snake_case name from the HTTP method and path, then applies optional overrides from a hint map. With `operationNaming: 'operationId'`, an operation the document names keeps its `operationId`-derived name (`Operation.name`, so `operationIdTransform` applies) instead, snake_cased word by word — a lower-case letter before a capital, a digit or a run of capitals before a capitalized word, and any character that is not a letter or digit mark a boundary, so `getSSOAuthorizationUrl` resolves to `get_sso_authorization_url`, `createM2MApp` to `create_m2m_app` and an id a transform keeps as written, `pets:adopt`, to `pets_adopt` — and only a path-named operation goes through the algorithm; a hint still overrides either.

Emitters consume `ctx.resolvedOperations` instead of computing names independently, ensuring all SDKs use the same method names (converted to each language's convention).

Configure hints and mount rules in `oagen.config.ts`:

```ts
export default {
  operationHints: {
    'GET /sso/authorize': { name: 'get_authorization_url' },
    // Correct a mis-detected pagination strategy (same shape as the spec's x-pagination extension)
    'GET /pets': { pagination: { strategy: 'page' } },
    'POST /user_management/authenticate': {
      split: [
        { name: 'authenticate_with_password', targetVariant: 'PasswordRequest', ... },
      ],
    },
  },
  mountRules: {
    Connections: 'SSO',           // All Connections ops mount on SSO
    DirectoryGroups: 'DirectorySync',
  },
  modelHints: {
    // Pin a model's placement when "first service to reference it wins"
    // would otherwise drift as the spec evolves.
    User: 'UserManagementUsers',
  },
};
```

Review resolved names with `oagen resolve`:

```bash
oagen resolve --spec openapi.yml --format table   # Markdown review table
oagen resolve --spec openapi.yml --format json     # JSON for programmatic use
```

See [`src/ir/operation-hints.ts`](src/ir/operation-hints.ts) for types and [`docs/architecture/ir-types.md`](docs/architecture/ir-types.md) for the full reference.

## Commands

| Command            | Purpose                                             |
| ------------------ | --------------------------------------------------- |
| `oagen parse`      | Parse a spec and print IR JSON                      |
| `oagen init`       | Scaffold an emitter project                         |
| `oagen generate`   | Run a registered emitter                            |
| `oagen resolve`    | Review resolved operation names (table or JSON)     |
| `oagen diff`       | Check whether HTTP clients remain compatible        |
| `oagen diff --sdk` | Compare the SDK models and operations in two specs  |
| `oagen extract`    | Advanced: extract an SDK API surface for compat use |
| `oagen verify`     | Advanced: smoke-test output and run compat checks   |

**Migrating existing diff jobs**

Use `oagen diff --sdk --old v1.yml --new v2.yml` to keep the previous SDK verdict and report. Move existing SDK approvals from `diff.allow` to `diff.sdkAllow`. The default command and its `--wire` alias use `diff.allow` for HTTP changes identified by operation, kind and JSON Pointer. See the [CLI reference](docs/cli.md#oagen-diff).

## Documentation

- [Docs Overview](docs/index.md)
- [Core Docs](docs/core/index.md)
- [Advanced Docs](docs/advanced/index.md)
- [Contributor Docs](docs/contributor/index.md)
- [Public API Policy](docs/contributor/public-api.md)
- [Versioning and Migration](docs/contributor/versioning.md)

## Advanced Workflows

oagen also includes tooling for a more opinionated migration workflow:

- extract the public API of an existing SDK
- generate a replacement while preserving names and exports
- verify the generated SDK against smoke tests and compatibility checks
- integrate generated files into a live SDK tree

Those workflows are documented separately because they are not required to use the core framework:

- [Workflows](docs/architecture/workflows.md)
- [Extractor Contract](docs/architecture/extractor-contract.md)
- [CLI Reference](docs/cli.md)

## AI / Plugin Tooling

This repo ships with Claude Code plugin assets and skills for scaffold-and-verify workflows. The framework is usable without any agent tooling.

If you need them, start here:

- [Agent Docs](docs/agents/architecture.md)
- [Emitter Agent Docs](docs/agents/emitters.md)
- [Testing Agent Docs](docs/agents/testing.md)

## Development

```bash
npm install
npm run build
npm test
npm run typecheck
```
