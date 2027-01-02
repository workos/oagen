# Verify Compat

`oagen verify` runs compatibility checks as part of its verification pipeline. This document covers the compat-specific CLI flags, report outputs, and CI integration.

## CLI Flags

### Existing Flags (Compat-Related)

| Flag                   | Description                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--api-surface <path>` | Baseline API surface JSON — enables compat verification                                                                                                                                                                                                 |
| `--spec <path>`        | OpenAPI spec for spec-scoped comparison                                                                                                                                                                                                                 |
| `--scope <mode>`       | `full` or `spec-only` (default: `spec-only` when `--spec` provided); `spec-only` compares the models and the classes and methods the config's `mountRules`, `operationHints` and `operationNaming` resolve the operations to, as `generate` writes them |
| `--max-retries <n>`    | Max overlay patch iterations (default: 3)                                                                                                                                                                                                               |
| `--diagnostics`        | Write `verify-diagnostics.json`                                                                                                                                                                                                                         |

### New Flags (Classified Compat)

| Flag                       | Description                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--compat-report <path>`   | Write machine-readable classified compat report to this path                                             |
| `--compat-fail-on <level>` | Override fail threshold: `none`, `breaking`, or `soft-risk`                                              |
| `--compat-baseline <path>` | Baseline API surface JSON. See [The Baseline](#the-baseline)                                             |
| `--compat-explain`         | Print the summary of the classified compat changes. See [Human Summary](#human-summary---compat-explain) |

CLI flags take precedence over `oagen.config.ts` settings.

## The Baseline

The compat step compares the SDK in `--output` with a baseline: the API surface JSON that `oagen extract` writes. `verify` makes the compat step when a setting names a baseline. Three settings can name it, and `verify` reads the first of them that is set:

1. `--compat-baseline <path>`
2. `--api-surface <path>`
3. `compat.baselinePath` in `oagen.config.ts`

A flag comes before the config. With `compat.baselinePath`, a run without the two flags makes the compat step. The example shows the lines of the step:

```ts
// oagen.config.ts
export default {
  compat: { baselinePath: "sdk-node-surface.json" },
};
```

```
$ oagen verify --lang node --output ./sdk --spec openapi.yml
Baseline: /project/sdk-node-surface.json (from compat.baselinePath)
(scoped to spec: 6/6 baseline symbols in scope)
compat: 100% (6/6 symbols preserved)
Compat: passed
```

- A path of a flag is relative to the working directory. A relative `compat.baselinePath` is relative to the directory of the config file. `compat.reportPath` stays relative to the working directory.
- The `Baseline:` line names the file and the setting that gives it. A run that gets the baseline from `--api-surface` does not print the line.
- The compat scope, the overlay, the retry and the staleness step (`--old-spec`) read the same baseline.
- Without a baseline, `verify` makes no compat step, and it reads no other key of the `compat` section.
- `compat.baselinePath` is one file, and an API surface holds one language. In a config for more than one language, give the baseline of each run with a flag.
- `oagen generate` does not read `compat.baselinePath`. Give `generate` the baseline for its overlay with `--api-surface`.

`verify` stops with exit code 1 on a baseline that it cannot read:

- a `compat.baselinePath` that is not a string with text: `ConfigError: compat.baselinePath: not a path`. `verify` checks the key when a flag gives the baseline, too;
- a compat snapshot, the file of `oagen compat-extract`: `error: --compat-baseline: "snapshot.json" is a compat snapshot, and the compat step of verify reads an API surface`. The compat scope, the overlay and the retry read the classes and the types of an API surface;
- a file that is not there: `Error: ENOENT: no such file or directory, open '/project/sdk-node-surface.json'`.

## Report Outputs

The report and the summary below are the output of one run. The baseline names the second parameter of `Pets.list_pets` `max`, and it types `Toy.id` as a `number`. The SDK names the parameter `limit`, and it types `Toy.id` as a `string`:

```bash
oagen verify --lang node --output ./sdk --spec openapi.yml --api-surface baseline.json --compat-report compat-report.json --compat-explain
```

### Machine-Readable Report (`--compat-report`)

```json
{
  "schemaVersion": "1",
  "language": "node",
  "summary": {
    "breaking": 1,
    "softRisk": 1,
    "additive": 0
  },
  "changes": [
    {
      "severity": "soft-risk",
      "category": "parameter_renamed",
      "symbol": "Pets.list_pets",
      "conceptualChangeId": "chg_parameter_renamed_pets.list_pets_max",
      "provenance": "unknown",
      "old": { "parameter": "max" },
      "new": { "parameter": "limit" },
      "message": "Parameter `max` renamed to `limit` on `Pets.list_pets`"
    },
    {
      "severity": "breaking",
      "category": "field_type_changed",
      "symbol": "Toy.id",
      "conceptualChangeId": "chg_field_type_changed_toy.id",
      "provenance": "unknown",
      "old": { "type": "number" },
      "new": { "type": "string" },
      "message": "Type changed for `Toy.id` from `number` to `string`"
    }
  ]
}
```

The classifier gives each change the provenance `unknown`, so `provenance` is `unknown` in each report.

`language` is the language of the run: the value of `--lang`. `oagen compat-diff --output` writes a report of the same form, with the language of the baseline snapshot (see [The language of the report](../cli.md#the-language-of-the-report)). `oagen compat-summary` shows the language in its status header, and as the label of a report in a rollup.

### Human Summary (`--compat-explain`)

With `--compat-explain`, `verify` prints a summary of the classified changes below the lines of the compat step. `explain: true` in the `compat` section of the config gives the same summary without the flag:

```
Compat report:
  1 breaking, 1 soft-risk, 0 additive

  Breaking:
    [field_type_changed] Toy.id — Type changed for `Toy.id` from `number` to `string`

  Soft-risk:
    [parameter_renamed] Pets.list_pets — Parameter `max` renamed to `limit` on `Pets.list_pets`
```

- The first line names no language. The report of `--compat-report` names the language of the run.
- The line of a change has the `category`, the `symbol` and the `message` that the change has in the report. See [The text of a message](../cli.md#the-text-of-a-message).
- A change with a remediation hint has a second line, which starts with `hint:`. See [Remediation Hints](compatibility-policy.md#remediation-hints).
- The summary does not list the additive changes. Its last line gives their count, for example `Additive: 2 new symbol(s)`. A run with no additive change has no such line.
- A line `provenance: …` comes below a change only when the `provenance` of the change is not `unknown`. Each change has the provenance `unknown`, so a run prints no such line.

`oagen compat-diff` prints a summary of this form for each run. Its `--explain` flag adds the `provenance:` lines only, so the flag changes no line of the output.

### Diagnostics (`--diagnostics`)

The existing `verify-diagnostics.json` continues to include legacy compat data (preservation score, violations by category/severity). The new classified report is written separately via `--compat-report`.

### The `compat:` line

The compat step prints how many baseline symbols it compares, and how many of them the SDK preserves:

```
(scoped to spec: 3/6 baseline symbols in scope)
compat: 67% (2/3 symbols preserved)
  [symbol_removed] breaking: Pet — Symbol `Pet` was removed
  [symbol_removed] breaking: Pet.id — Symbol `Pet.id` was removed
  [symbol_removed] breaking: Pet.status — Symbol `Pet.status` was removed
```

- A symbol is a class, an interface, a type alias or an enum of the baseline. A method, a field and an enum member are members of a symbol.
- The second count of the `compat:` line is the count of the baseline symbols in scope: the first count of the `scoped to spec` line. With `--scope full`, or with no `--spec`, each baseline symbol is in scope.
- The SDK preserves a symbol when no breaking change and no soft-risk change names the symbol or one of its members. In the example, the three changes name `Pet` and two members of `Pet`, so one symbol of three is not preserved.
- A symbol or a member that the SDK adds is not a part of the baseline, so it is not in the two counts. The line `+ N new symbols added` counts each new symbol and each new member: a new enum with two members gives `+ 3 new symbols added`.
- The fail policy does not change the counts. A symbol with an approved change is not preserved: the SDK still has the change.
- The percentage is `100` only when the SDK preserves each symbol, and `0` only when it preserves none.
- With no baseline symbol in scope, the line is `compat: no baseline symbol in scope`, with no percentage.

`verify-diagnostics.json` has the same numbers: `compatCheck.totalBaselineSymbols`, `compatCheck.preservedSymbols` and `compatCheck.preservationScore`. With no baseline symbol in scope, `preservationScore` is `100`.

## Failure Thresholds

The verify command fails when unapproved changes meet or exceed the fail threshold:

| `--compat-fail-on` | Fails on                                 |
| ------------------ | ---------------------------------------- |
| `none`             | Never fails for compat changes           |
| `breaking`         | Unapproved breaking changes (default)    |
| `soft-risk`        | Unapproved breaking OR soft-risk changes |

Approved changes (matched by `compat.allow` in config) are excluded from the failure threshold.

The threshold and the approvals are the fail policy of a run. The compat step of `verify` sets its exit code from this policy:

- The threshold comes from `--compat-fail-on`. Without the flag, it comes from `compat.failOn` in `oagen.config.ts`. Without the two, it is `breaking`.
- A change fails the run when its severity is at the threshold and no approval of `compat.allow` matches it.
- When a change fails the run, the compat step stops `verify` with exit code 1. The smoke step does not run.
- When no change fails the run, `verify` goes to the next step. A failure of the smoke step keeps its exit code (1 or 2).
- `verify` reads the policy when the compat step runs: in a run with a baseline (see [The Baseline](#the-baseline)). A run without that step does not read it.

For example, the baseline types `Toy.id` as a `number`, and the SDK types it as a `string`. The examples show the lines of the compat step about the changes and the result. Without a compat setting, the run fails:

```
$ oagen verify --lang node --output ./sdk --spec openapi.yml --api-surface baseline.json
  [field_type_changed] breaking: Toy.id — Type changed for `Toy.id` from `number` to `string`

Compat violations found — fix the emitter and re-run `oagen verify`.
$ echo $?
1
```

With `--compat-fail-on none`, or with `compat: { failOn: 'none' }`, the same run passes the compat step:

```
  [field_type_changed] breaking: Toy.id — Type changed for `Toy.id` from `number` to `string`
Fail threshold 'none': compat changes do not fail the run
Compat: passed
```

With an approval, the run passes at each threshold:

```ts
compat: {
  allow: [{ symbol: 'Toy.id', category: 'field_type_changed', reason: 'The id is a string in v2.' }],
}
```

```
  [field_type_changed] breaking: Toy.id — Type changed for `Toy.id` from `number` to `string` (approved)
0 unapproved change(s) at or above 'breaking' threshold, 1 approved
Compat: passed
```

With `--compat-fail-on soft-risk`, a soft-risk change fails the run:

```
  [parameter_renamed] soft-risk: Pets.list_pets — Parameter `max` renamed to `limit` on `Pets.list_pets`
1 unapproved change(s) at or above 'soft-risk' threshold

Compat violations found — fix the emitter and re-run `oagen verify`.
```

`verify` marks each approved change with `(approved)`. It prints the line about the threshold when the policy gives a result that the default policy does not give: a breaking change that does not fail the run, or a soft-risk change that fails it. Thus a run without a compat setting has no such line.

One approval covers one change. For a removed type, `verify` reports one `symbol_removed` change for the type and one for each of its members (`Pet`, `Pet.id`). Each of them needs an approval.

A setting that is not valid stops `verify` with exit code 1, before the first compat check:

- a threshold that is not one of the three: `error: --compat-fail-on: unknown fail level "bogus". The levels are "none", "breaking", "soft-risk".` `verify` checks `compat.failOn` too when the flag gives the threshold;
- a key that the `compat` section does not have: `ConfigError: compat: unknown key "failon". The keys are "failOn", "reportPath", "explain", "baselinePath", "languagePolicy", "allow".` Without the check, the key is not read, and the threshold is `breaking`;
- an approval that the validation rejects, or that the matcher cannot read as it is written: `ConfigError: compat.allow[0]: Approval must include a reason`. See [Matching Rules](compatibility-policy.md#matching-rules).

`verify` writes the report of `--compat-report` and prints the explanation of `--compat-explain` for a step that passes and for a step that fails.

`oagen compat-diff` asks the same function for its exit code (`applyCompatFailPolicy` in `src/compat/policy.ts`). It gets the threshold from `--fail-on`, and it reads no approval.

## CI Integration

There are two CI models: **integrated** (via `oagen verify`) and **file-based** (via standalone `compat-extract` / `compat-diff` / `compat-summary` commands). The file-based model is recommended for new setups.

### File-Based CI (Recommended)

The file-based model uses `.oagen-compat-snapshot.json` as a committed baseline artifact. On each PR, the candidate SDK is extracted, diffed against the baseline, and a summary is posted as a PR comment.

```yaml
name: Compat Check
on: [pull_request]

jobs:
  compat:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        lang: [node, php, python, ruby, go, kotlin, dotnet, elixir, rust]
    steps:
      - uses: actions/checkout@v4

      - name: Generate candidate SDK
        run: oagen generate --spec openapi.yml --lang ${{ matrix.lang }} --output ./generated

      - name: Extract candidate snapshot
        run: |
          oagen compat-extract \
            --sdk-path ./generated \
            --lang ${{ matrix.lang }} \
            --output /tmp \
            --spec openapi.yml

      - name: Diff against baseline
        run: |
          oagen compat-diff \
            --baseline .oagen-compat-snapshot.json \
            --candidate /tmp/.oagen-compat-snapshot.json \
            --output compat-report-${{ matrix.lang }}.json \
            --fail-on breaking

      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: compat-report-${{ matrix.lang }}
          path: compat-report-${{ matrix.lang }}.json

  summary:
    needs: compat
    if: always()
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/download-artifact@v4
        with:
          pattern: compat-report-*
          merge-multiple: true

      - name: Post cross-language PR summary
        run: |
          oagen compat-summary \
            --report compat-report-*.json \
            | gh pr comment ${{ github.event.pull_request.number }} --body-file -
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

For a single-language project, simplify to one job without the matrix:

```bash
oagen compat-extract --sdk-path ./generated --lang node --output /tmp --spec openapi.yml
oagen compat-diff --baseline .oagen-compat-snapshot.json --candidate /tmp/.oagen-compat-snapshot.json --output report.json --fail-on breaking
oagen compat-summary --report report.json | gh pr comment --body-file -
```

#### Baseline Management

The baseline snapshot is committed to the repository and updated as part of the release process:

```bash
# After releasing a new SDK version, update the baseline
oagen compat-extract --sdk-path . --lang node --output .
git add .oagen-compat-snapshot.json
git commit -m "chore: update compat baseline for v2.1.0"
```

#### Report-Only Mode (Phase 4)

To run compat checks without blocking PRs, set `--fail-on none`:

```bash
oagen compat-diff \
  --baseline .oagen-compat-snapshot.json \
  --candidate /tmp/candidate-snapshot.json \
  --output compat-report.json \
  --fail-on none
```

The PR summary will still be posted, but the job will not fail. Switch to `--fail-on breaking` when ready for hard enforcement.

### Integrated CI (via `oagen verify`)

The `oagen verify` command runs compat checks as part of its verification pipeline. This is suitable when you want smoke tests and compat checks in a single step.

```yaml
- name: Verify SDK
  run: |
    oagen verify \
      --lang php \
      --output ./generated \
      --api-surface sdk-php-surface.json \
      --spec openapi.yaml \
      --compat-report compat-report.json \
      --compat-fail-on breaking \
      --diagnostics
```

### Exit Codes

| Code | Meaning                                  |
| ---- | ---------------------------------------- |
| 0    | All checks passed                        |
| 1    | Compat violations or smoke test findings |
| 2    | SDK compile errors                       |

A compat violation is a change that fails the run by the fail policy. See [Failure Thresholds](#failure-thresholds).

## How to Read and Act on Findings

### Breaking Changes

1. Find the source of the change: a change of the spec, or a change of the emitter. The `provenance` field does not give the source, because it is `unknown` for each change.
2. If spec-driven: this may need a major version release
3. If emitter-driven: fix the emitter to preserve backward compatibility
4. If intentional: add an approval to `oagen.config.ts`

### Soft-Risk Changes

1. Review whether callers are likely affected
2. If safe: no action needed (or add approval for documentation)
3. If risky: fix the emitter or bump the release level

### Additive Changes

Safe to ship. No action needed.

## Overlay Retry Loop

The existing overlay retry loop (`--max-retries`) continues to work with the legacy compat system. It patches `public-api` and `export-structure` violations by correcting overlay mappings and regenerating with the settings `generate` reads from the config (`operationHints`, `mountRules`, `operationNaming`, `modelHints`, `emitterOptions`, and `publicClientOmitFields` with `--public-client`), so each retry rewrites the SDK `generate` wrote. The classified compat report runs after the overlay loop has converged.

A retry that stops removes no file from `--output`. The retry does the checks of `generate` before it deletes the generated files, and it writes those files back with their bytes if the regeneration stops after the delete. `verify` then stops with the error of `generate`. A write of the regeneration that stops leaves `--output` as it was too, because the write step of `generate` is all or nothing. See [`oagen verify`](../cli.md#oagen-verify).

The fail policy decides when the retry starts and when it stops (see [Failure Thresholds](#failure-thresholds)). The retry starts only when a change fails the run. Thus a run with `--compat-fail-on none` makes no retry, and it does not regenerate the SDK. The same holds when each change at the threshold has an approval. A retry gives no patch to an approved change, but it writes each generated file again, as each retry does. The retry stops when no change fails the run. If a change still fails the run and the retry has no patch for it, `verify` exits with code 1.
