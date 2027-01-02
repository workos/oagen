import { readFileSync, writeFileSync } from 'node:fs';
import { validateSnapshot } from '../compat/schema.js';
import { diffSnapshots } from '../compat/differ.js';
import { generateReport, formatHumanSummary, languageName } from '../compat/report.js';
import { applyCompatFailPolicy, resolveCompatFailPolicy } from '../compat/policy.js';
import type { CompatSnapshot } from '../compat/ir.js';

export async function compatDiffCommand(opts: {
  baseline: string;
  candidate: string;
  output?: string;
  failOn?: string;
  explain?: boolean;
}): Promise<void> {
  // `--fail-on` gives the fail level, and the command reads no approval. A
  // level that is not known stops the command before it reads a file.
  const failPolicy = resolveCompatFailPolicy({ flag: { name: '--fail-on', value: opts.failOn } });

  const baselineData = JSON.parse(readFileSync(opts.baseline, 'utf-8'));
  const candidateData = JSON.parse(readFileSync(opts.candidate, 'utf-8'));

  if (!validateSnapshot(baselineData)) {
    throw new Error(`Invalid baseline snapshot: ${opts.baseline}`);
  }
  if (!validateSnapshot(candidateData)) {
    throw new Error(`Invalid candidate snapshot: ${opts.candidate}`);
  }

  const baseline = baselineData as CompatSnapshot;
  const candidate = candidateData as CompatSnapshot;

  const diff = diffSnapshots(baseline, candidate);

  // Human-readable output to terminal
  console.log(formatHumanSummary(diff, { explain: opts.explain }));

  // Machine-readable output to file
  if (opts.output) {
    // The report names the language of the comparison. The differ classifies
    // each change with the language of the baseline, so that language comes
    // first. A baseline that records no language is of the same SDK as the
    // candidate: the candidate names the language then. `compat-summary`
    // shows the language, and a rollup has one column for each report.
    const language = languageName(baseline.source.language) ?? languageName(candidate.source.language);
    const report = generateReport(diff, language);
    writeFileSync(opts.output, JSON.stringify(report, null, 2));
    console.log(`Report written to ${opts.output}`);
  }

  // Fail if threshold exceeded. `verify` asks the same function.
  const { failing } = applyCompatFailPolicy(diff.changes, failPolicy, baseline.source.language);
  if (failing.length > 0) {
    process.exitCode = 1;
  }
}
