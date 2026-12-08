# Testing And Smoke Validation

Use this guide when changing framework behavior, emitter-generated output, or compat verification coverage.

## Quick Start: Spec Update Pipeline

When a new spec version arrives:

```bash
oagen diff --old v1.yml --new v2.yml --report         # review what changed
oagen generate --spec v2.yml --lang node --output ./sdk
oagen verify --spec v2.yml --lang node --output ./sdk

# With custom smoke runner
oagen verify --spec v2.yml --lang node --output ./sdk --smoke-runner ./my-runner.ts
```

Exit 0 = all passed. Exit 1 = findings (`smoke-diff-findings.json`). Exit 2 = compile error (`smoke-compile-errors.json`).

See [Workflows](../architecture/workflows.md) for the full workflow diagram (setup vs. ongoing).

## Unit And Integration Tests

- `test/` mirrors `src/`
- Prefer `toMatchInlineSnapshot()` for representative output assertions

## CLI Tests

A test that needs the CLI calls `runCli` from `test/helpers/run-cli.ts`. Do not start `src/cli/index.ts` with `execFile` in a test.

```ts
import { runCli } from "../helpers/run-cli.js";

const result = await runCli(["parse", "--spec", spec, "--config", config]);
expect(result).toMatchObject({ code: 0, stderr: "" });
```

- The result has `code`, `stdout` and `stderr`.
- `{ cwd }` sets the working directory of the run. `{ env }` gives the full environment of the run. Without `env`, the run has the environment of the tests, without `OPENAPI_SPEC_PATH` and without a `.env` file.
- By default, the CLI runs in the process of the test: the runner calls `createProgram` of `src/cli/run.ts`, as the bin entry does. A real process for each call takes some hundred milliseconds.
- Each run gets new modules, and its own `process.argv`, `process.env`, working directory, `console`, `process.exit` and `process.exitCode`. Thus the registries of the emitters and the extractors are empty at the start of a run, as in a new process. The runner puts each of these back after the run.
- One run is active at a time. A second call waits for the first.

### Run the CLI tests on real processes

`OAGEN_CLI_TESTS=process` starts a real process for each call:

```bash
OAGEN_CLI_TESTS=process npm test -- test/cli test/helpers
```

Do this after a change to `src/cli/index.ts`, to `src/cli/run.ts` or to `test/helpers/run-cli.ts`. Each test must pass in the two modes. The CI job `CLI tests on real processes` runs `test/cli` in this mode for each push, at the same time as the shards, and the check `test` fails when that job fails.

`OAGEN_CLI_TESTS_LOG=<directory>` writes one JSON line for each call: the test, the arguments, the exit code, stdout and stderr. To find a call that differs, run the tests one time in each mode and compare the lines.

`runCli(args, { mode: 'process' })` starts a real process for one call. Use it when a test needs one of these:

- The bin entry itself: `dotenv/config` and `program.parse()`. `test/cli/index.test.ts` has these tests, and each of its tests starts a real process.
- The full report of Node for an error that no code catches. In the process of the test, the report does not have its first lines, and the stack lines are different.
- A config file that the test writes two times at one path, with different content. Vitest keeps the first content of a module for the full run. The runner stops with an error when the CLI loads such a file.
- The CLI without a module mock (`vi.mock`) or the fake timers of the test file. These also act on a CLI that runs in the process of the test. The exception is `execFileSync`: the runner gives the CLI the real function, so the smoke step starts its scripts.

## Compat Verification

Compat verification checks that generated SDK code preserves the public API surface of an existing live SDK. It sits between unit tests and smoke tests in the testing pyramid:

- **Unit tests** — verify emitter logic in isolation (fast, no external dependencies)
- **Compat verification** — verify the API surface (names, signatures, exports) matches the live SDK
- **Smoke tests** — verify wire-level HTTP behavior against the real API

Compat verification catches regressions like renamed methods, changed parameter signatures, missing exports, and reorganized barrel files — issues that unit tests don't cover because they don't compare against the live SDK, and that smoke tests don't cover because they focus on HTTP behavior rather than API shape.

- Compat extraction: `oagen extract --sdk-path <path> --lang <language> --output <output>/sdk-{language}-surface.json`
- Compat verification: `oagen verify --api-surface <output>/sdk-{language}-surface.json --lang <language> --output <output>`
- Unified verify (includes compat): `oagen verify --api-surface <output>/sdk-{language}-surface.json --lang <language> --output <output>`
- Run `/verify-compat <language>` for the full guided workflow
- See `docs/architecture/extractor-contract.md` for building new language extractors
- The differ and overlay use `LanguageHints` from the extractor to handle language-specific type comparisons (nullability, unions, extraction artifacts, derived model names). See the "Language Hints" section in the extractor contract doc.

## Smoke Tests

Smoke scripts live under `scripts/smoke/`.

- **Verify (recommended):** `oagen verify --lang <language> --output <path>` (after `oagen generate`)
- **Custom smoke runner:** `oagen verify --lang <language> --output <path> --smoke-runner ./my-runner.ts` or set `smokeRunners` (per-language map) in `oagen.config.ts`
- General smoke runner: `npm run smoke`
- Raw baseline generation: `npm run smoke:raw`
- Spec-only baseline: `npm run smoke:baseline`
- Per-language SDK smoke tests: registered via `smokeRunners` in `oagen.config.ts`
- Diffing: `npm run smoke:diff`
- Validation: `npm run smoke:validate`

## Source Of Truth

- Smoke testing guide: `scripts/smoke/README.md`
- Create a smoke test with the `.claude` skill: `/generate-smoke-test <language>`
