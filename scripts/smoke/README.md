# Smoke Tests

Smoke tests verify that a generated SDK produces matching request behavior (HTTP method, path, query params, body keys) compared to raw HTTP calls against the target API. Response checks (status code, body keys) are INFO-level and non-blocking. Headers are not compared.

## Prerequisites

- `${NAMESPACE}_API_KEY` (or `API_KEY`) — set via a `.env` file in the project root (auto-loaded) or as an environment variable. The namespace is derived from the spec name (e.g. "Acme API" → `ACME_API_KEY`).
- `OPENAPI_SPEC_PATH` — path to the OpenAPI spec file (YAML or JSON), set via `.env` or environment variable
- For SDK tests: a built copy of the target SDK
- Optionally: `--smoke-config <path>` (or `SMOKE_CONFIG` env var) pointing to a JSON config file for skip lists, service priority, and service property mappings

## Two-Phase Workflow

### Phase 1: Generate a baseline

Choose one:

**Raw baseline (live API):** Calls the target API and captures ground-truth request/response pairs. Re-run only when the API spec changes.

```bash
npm run smoke:raw
```

Writes `smoke-results-raw.json`.

**Spec-only baseline (offline):** Generates expected request structure from the OpenAPI spec alone — no API key or network access needed. See [Spec-Only Baseline](#spec-only-baseline) below.

```bash
npm run smoke:baseline
```

Writes `smoke-results-spec-baseline.json`.

### Phase 2: Test the SDK against the baseline

```bash
# Against raw baseline (default)
npm run smoke -- --lang node --sdk-path ../path/to/sdk

# Against spec-only baseline
npm run smoke -- --lang node --sdk-path ../path/to/sdk --raw-results smoke-results-spec-baseline.json
```

---

## Smoke Config

A smoke config JSON file lets you customize skip lists, service priority, and service-to-SDK-property mappings. Pass it via `--smoke-config <path>` or the `SMOKE_CONFIG` env var.

To use a custom smoke runner script, pass `--smoke-runner <path>` to `oagen verify` or set `smokeRunners` (a per-language map) in `oagen.config.ts`. The CLI flag takes precedence over the config.

```json
{
  "skipOperations": ["operationToSkip"],
  "skipServices": ["ServiceToSkip"],
  "servicePriority": { "ImportantService": 10 },
  "servicePropertyMap": { "IRServiceName": "sdkPropertyName" },
  "paramServiceMap": { "paramName": "ServiceName" }
}
```

Without a config file, no operations or services are skipped, all services have equal priority (50), and SDK properties are resolved via `toCamelCase(serviceName)`.

To start from an example config:

```bash
npm run smoke:raw -- --smoke-config scripts/smoke/smoke.config.example.json
```

---

## Spec-Only Baseline

The spec-only baseline generates expected request structure from the OpenAPI spec without hitting a live API. For each planned operation it writes:

- `request.method` — from the operation's HTTP method
- `request.path` — with `<ID>` placeholders for path params
- `request.queryParams` — from required query params + `limit=1` for paginated ops
- `request.body` — expected body keys/structure from the request body model
- `response.status` — the declared primary success status (`Operation.responseStatusCode`: `200`, `201`, `204`, a lone `302`); `0` when the operation declares no 2xx or 3xx response, since a status the document does not describe cannot be predicted (nothing is guessed from the HTTP method)
- `response.body` — `null` (unknown without the API)

This enables offline verification of CRITICAL checks (method, path, query params, body keys) during development. Response-side checks (INFO-level) will show as "differs" since the baseline has null response bodies — that's expected and non-blocking.

```bash
npm run smoke:baseline
npm run smoke -- --lang node --sdk-path ../path/to/sdk --raw-results smoke-results-spec-baseline.json
```

Run by hand, the script parses `--spec` (or `OPENAPI_SPEC_PATH`) bare: no `oagen.config.ts` setting reaches it. `oagen verify` instead hands it `--ir <path>`, a JSON file holding the IR `verify` parsed with the config's settings (`operationIdTransform`, `transformSpec`, `operationHints`, …) exactly as `generate` parses it, so the baseline lists the operations `generate` reads: `Pets.list` under a transform that strips `PetsController_`, and no `Pets.get` under a `transformSpec` that drops `/pets/{id}`. The runner gets the same `--ir` beside `--spec`; `loadSmokeSpec(parseCliArgs())` from `@workos/oagen/smoke` reads it when present and parses `--spec` otherwise, so a runner that uses it plans the same operations as the baseline.

---

## Individual Steps

Each script writes its whole report to stdout before it exits, for each exit code. This is also true when stdout is a pipe, so `npm run smoke:diff | tee diff.log` gets a complete report. The message of a failure goes to stderr after the report. Thus the message follows the report when the two streams share one pipe (`2>&1`).

### Raw HTTP (`smoke/raw.ts`)

Calls the real API directly via `fetch` and captures request/response pairs. Redirects are never followed (`captureRawExchange` sends with `redirect: 'manual'`): each exchange records the operation's own response — the first hop — so a declared `302` is recorded as 302 and judged like any other status, and a redirect the document does not declare is reported as unexpected rather than hidden behind its target's 200. The redirect target is never requested. An SDK runner must capture the same hop (see the `generate-smoke-test` skill), or `smoke:diff` reports a status mismatch on every redirecting operation.

```bash
npm run smoke:raw
```

Outputs `smoke-results-raw.json`.

### Spec-Only Baseline (`smoke/baseline.ts`)

Generates expected request structure from the spec alone.

```bash
npm run smoke:baseline
```

Outputs `smoke-results-spec-baseline.json`.

### SDK Test (`smoke/sdk-{lang}.ts`)

Each language has a self-contained smoke test script (in the emitter project) that uses the target language's native HTTP interception to capture wire-level request/response pairs. Run via `oagen verify --lang <language> --output <path>` or with a custom runner via `--smoke-runner`.

Outputs `smoke-results-sdk-{lang}.json`.

### Diff (`smoke/diff.ts`)

Compares two result files and reports discrepancies.

```bash
npx tsx scripts/smoke/diff.ts --raw path/to/raw.json --sdk path/to/sdk.json
```

Exit code 0 if no critical mismatches and no operations missing from the SDK, 1 otherwise.

---

## Environment Variables

All variables can be set in a `.env` file in the project root. The smoke scripts auto-load it (existing env vars take precedence).

| Variable                            | Default                 | Description                                                                          |
| ----------------------------------- | ----------------------- | ------------------------------------------------------------------------------------ |
| `${NAMESPACE}_API_KEY` or `API_KEY` | (required)              | API key for authentication. Namespace is derived from spec name.                     |
| `OPENAPI_SPEC_PATH`                 | (required)              | Path to the OpenAPI spec file (YAML or JSON). Can also be passed as `--spec <path>`. |
| `${NAMESPACE}_BASE_URL`             | spec's `servers[0].url` | Override the API base URL.                                                           |
| `SMOKE_CONFIG`                      | (optional)              | Path to smoke config JSON file. Can also be passed as `--smoke-config <path>`.       |
| `SMOKE_DELAY_MS`                    | `200`                   | Delay between requests (rate limiting)                                               |

---

## How It Works

The smoke test pipeline has 5 steps:

1. **Parse** — Read the OpenAPI spec into IR
2. **Plan** — Order operations by dependency and lifecycle (creates before gets, parent services before children)
3. **Execute** — Run each operation via raw HTTP or SDK, capturing request/response pairs
4. **Chain** — Extract IDs from responses to fill path params in subsequent operations
5. **Diff** — Compare raw baseline against SDK output by severity level

### Smoke Manifest

If the emitter implements `generateManifest`, a `smoke-manifest.json` file is generated alongside the SDK. This manifest maps `operationId`s directly to SDK method names and service accessors, providing deterministic method resolution (tier 0) that bypasses the heuristic exact/CRUD-prefix/fuzzy matching. The SDK smoke test loads the manifest automatically if present.

### Pre-flight Type Check

For TypeScript SDKs, `sdk-test.ts` runs a `tsc --noEmit` pre-flight check before executing the smoke test. This catches type errors in the generated SDK before any runtime testing begins.

### Validation

`npm run smoke:validate` performs an independent round-trip validation against the raw OpenAPI spec (loaded directly via `@redocly/openapi-core`, not via `parseSpec`). It validates SDK smoke results against the spec without needing a raw baseline.

---

## Diff Severity Levels

| Severity     | What's Compared                                    |
| ------------ | -------------------------------------------------- |
| **CRITICAL** | HTTP method, path, query params, request body keys |
| **WARNING**  | Request body values (on deterministic fields)      |
| **INFO**     | Response status code, response body keys           |

## Results File Format

Both `smoke-results-raw.json` and `smoke-results-sdk-{lang}.json` contain a `SmokeResults` object with an array of `CapturedExchange` records. Each exchange records the request sent, the response received, and outcome metadata:

- **`outcome`**: `"success"` (any status below 400: a 2xx, or a 3xx the operation itself returned, since redirects are not followed), `"api-error"` (4xx/5xx or network failure), or `"skipped"` (missing path params or no SDK mapping)
- **`unexpectedStatus`**: `true` when the operation's declared responses do not cover the response status code: no explicit code, no `1XX`–`5XX` range response containing it, and no `default` response. An operation that declares no responses (no `responses` key, or an empty map) covers nothing, so any status it returns is unexpected. An explicit 1xx code (`101`) is not checked: the IR does not carry one, so only a `1XX` range or a `default` response covers a 1xx status. Only present when `true`.
- **`expectedStatusCodes`**: The explicit status codes declared in the spec: every declared 2xx/3xx code (`Operation.responseStatusCode` plus every `successResponses` entry) and every error code; nothing is implied from the HTTP method, so an operation declaring no 2xx/3xx response lists no success code. A range or `default` response is not listed here. Only present when `unexpectedStatus` is `true`.
- **`expectedStatuses`**: Everything the declared responses cover — `codes` (the same list as `expectedStatusCodes`), `ranges` (the `1XX`–`5XX` range keys, in declaration order) and `hasDefault` (whether a `default` response exists). Only present when `unexpectedStatus` is `true`.
- **`provenance`**: (SDK results only) Records how the SDK method was resolved — includes `resolutionTier` (`exact`, `crud-prefix`, `fuzzy`, or `manifest`), `resolutionConfidence`, and the `sdkMethodName` used.

The console summary also reports the count of unexpected status codes, cleanup failures, and lists each unexpected status with everything the spec covers (explicit codes, then ranges, then `default`; `none (no responses declared)` when the operation declares none):

```
Results: 30 success, 80 api-error, 48 skipped, 5 unexpected status, 2 cleanup failures

Unexpected status codes:
  Organizations.retrieve: got 404, expected 200/201/422/5XX
```

## Skipped Operations

Operations requiring complex preconditions (OAuth flows, magic auth, password resets, etc.) can be skipped via the smoke config file. See the `skipOperations` and `skipServices` fields in the config JSON.

## Asymmetric Skips

When an operation is skipped in one result set but executed in the other, the diff emits a CRITICAL finding. This catches cases where the SDK can't resolve an operation that raw HTTP handled (or vice versa). Both-skipped operations are reported separately and are non-blocking.

## Missing Operations

Operations present in one result set but absent from the other are tracked as `missingFromSdk` or `missingFromRaw` arrays in the findings file. Operations missing from the SDK result fail the build (exit code 1), since they indicate the SDK did not attempt an operation that the baseline covered. Operations missing from raw are reported but non-blocking.

---

## Adding a New Language

Use the skill: `/generate-smoke-test <language>` — it walks through HTTP interception strategy, SERVICE_MAP discovery, method resolution, argument construction, and creates a self-contained `smoke/sdk-{lang}.ts` script in the emitter project.

Each language's smoke test is a single file that:

1. Imports shared infrastructure from `@workos/oagen/smoke` (operation planning, payload generation, ID registry)
2. Sets up HTTP interception native to the target language/SDK
3. Iterates planned operations, calling SDK methods and capturing exchanges
4. Writes `smoke-results-sdk-{lang}.json`

Smoke runners are registered via `smokeRunners` (a per-language map) in `oagen.config.ts` or the `--smoke-runner` CLI flag.

---

## Spec Update Pipeline

When a new spec version arrives, regenerate the SDK and verify:

```bash
oagen diff --sdk --old v1.yml --new v2.yml   # preview SDK changes
oagen generate --spec v2.yml --lang {lang} --output {sdk-path}
oagen verify --spec v2.yml --lang {lang} --output {sdk-path}
```

If no baseline exists, `verify` auto-generates a spec-only baseline (offline, no API key needed) from the IR it parsed with the config's settings (see [Spec-Only Baseline](#spec-only-baseline)). To use a specific baseline:

```bash
oagen verify --lang {lang} --output {sdk-path} --raw-results smoke-results-raw.json
```

**Exit codes from `oagen verify`:**

| Code | Meaning                                                                  | Structured output           |
| ---- | ------------------------------------------------------------------------ | --------------------------- |
| 0    | Clean — all checks passed                                                | —                           |
| 1    | Findings — CRITICAL mismatches, compat violations, or missing operations | `smoke-diff-findings.json`  |
| 2    | Compile error — SDK failed type check                                    | `smoke-compile-errors.json` |

## Emitter-Fixing Loop (during /generate-sdk only)

When first building an emitter, generate + verify may fail because the emitter
doesn't produce correct output yet. Fix the emitter, re-run, repeat until
verify exits 0. Once the emitter is stable, this loop is no longer needed —
the spec update pipeline above takes over.

**Remediation guide** (printed on failure, also here for reference):

| Finding                          | Fix location                                                              |
| -------------------------------- | ------------------------------------------------------------------------- |
| "HTTP method differs"            | Emitter's `resources.ts` — method generation (in emitter project)         |
| "Request path structure differs" | Emitter's `resources.ts` — path interpolation (in emitter project)        |
| "Query parameters differ"        | Emitter's `resources.ts` — query param serialization (in emitter project) |
| "Request body key sets differ"   | Emitter's `models.ts` or `resources.ts` — model serialization             |
| "Skipped in SDK"                 | Smoke runner `smoke/sdk-{lang}.ts` — method resolution                    |
| "Missing from SDK"               | Smoke runner `smoke/sdk-{lang}.ts` — method mapping                       |

**Cross-session handoff:** The findings file (`smoke-diff-findings.json`) is the
primary handoff state. It includes CRITICAL/WARNING/INFO findings, `missingFromSdk`
and `missingFromRaw` operation lists, a `configuration` block, and a `coverage`
summary. Read it to see what's broken, fix those emitter files, re-run.

See [Workflows](../../docs/architecture/workflows.md) for the full workflow diagram.
