/**
 * Runs an SDK smoke test + diff against an existing raw baseline.
 *
 * Usage:
 *   npm run smoke -- --lang node --sdk-path path/to/acme-node
 *   npm run smoke -- --lang ruby --sdk-path path/to/acme-ruby
 *   npm run smoke -- --lang node --sdk-path path/to/acme-node --raw-results custom-baseline.json
 *
 * Requires OPENAPI_SPEC_PATH env var (or --spec <path>) pointing to the OpenAPI spec.
 * The --lang flag is required and selects which SDK runner to use
 * (e.g. "node" → scripts/smoke/sdk-node.ts).
 */

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CommandError } from '../../src/errors.js';
import { runScript } from './run.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// The code is in a function, so a failure can stop it with an error. A
// failure must not call `process.exit`: see `runScript`.
async function main(): Promise<void> {
  const args = process.argv.slice(2);

  // Extract --lang <name> (required)
  const langIdx = args.indexOf('--lang');
  const forwardedArgs = [...args];

  if (langIdx === -1 || !args[langIdx + 1]) {
    throw new CommandError('--lang is required (e.g. --lang node, --lang ruby)', '', 1);
  }

  const lang = args[langIdx + 1];
  forwardedArgs.splice(langIdx, 2);

  // Extract --raw-results <path>
  const rawResultsIdx = forwardedArgs.indexOf('--raw-results');
  let rawResultsPath = 'smoke-results-raw.json';

  if (rawResultsIdx !== -1 && forwardedArgs[rawResultsIdx + 1]) {
    rawResultsPath = forwardedArgs[rawResultsIdx + 1];
    forwardedArgs.splice(rawResultsIdx, 2);
  }

  // Resolve the SDK runner script relative to this file's directory
  const sdkScript = resolve(__dirname, `sdk-${lang}.ts`);
  if (!existsSync(sdkScript)) {
    const lines = [`No smoke runner found for language "${lang}" (expected ${sdkScript})`, `Available runners:`];
    for (const f of readdirSync(__dirname)) {
      const match = f.match(/^sdk-(.+)\.ts$/);
      if (match && match[1] !== 'test') {
        lines.push(`  --lang ${match[1]}`);
      }
    }
    throw new CommandError(lines.join('\n'), '', 1);
  }

  const sdkResultsPath = `smoke-results-sdk-${lang}.json`;

  const diffArgs = ['--raw', rawResultsPath, '--sdk', sdkResultsPath];

  // Pre-flight: tsc compile check on SDK if tsconfig.json exists
  const sdkPathIdx = forwardedArgs.indexOf('--sdk-path');
  const sdkPathValue = sdkPathIdx !== -1 && forwardedArgs[sdkPathIdx + 1] ? forwardedArgs[sdkPathIdx + 1] : undefined;

  if (sdkPathValue) {
    const tsconfigPath = resolve(sdkPathValue, 'tsconfig.json');
    if (existsSync(tsconfigPath)) {
      console.log(`\n${'='.repeat(60)}`);
      console.log(`Type-checking SDK at ${sdkPathValue}`);
      console.log('='.repeat(60));

      try {
        execFileSync('npx', ['tsc', '--noEmit', '--project', sdkPathValue], {
          stdio: 'pipe',
          env: process.env,
        });
        console.log('  Type check passed');
      } catch (err) {
        const output = (err as { stdout?: Buffer; stderr?: Buffer }).stdout?.toString() ?? '';
        const findings = parseTscOutput(output);
        writeFileSync('smoke-compile-errors.json', JSON.stringify(findings, null, 2));
        throw new CommandError(`  Type check failed (${findings.length} errors). See smoke-compile-errors.json`, '', 2);
      }
    }
  }

  const steps: [string, string[]][] = [
    [sdkScript, forwardedArgs],
    [resolve(__dirname, 'diff.ts'), diffArgs],
  ];

  for (const [script, scriptArgs] of steps) {
    console.log(`\n${'='.repeat(60)}`);
    console.log(`Running ${script}`);
    console.log('='.repeat(60));

    try {
      execFileSync('npx', ['tsx', script, ...scriptArgs], {
        stdio: 'inherit',
        env: process.env,
      });
    } catch {
      // The step printed its output, so the error has no message.
      throw new CommandError('', '', 1);
    }
  }
}

function parseTscOutput(output: string): Array<{ file: string; line: number; code: string; message: string }> {
  const errors: Array<{ file: string; line: number; code: string; message: string }> = [];
  const re = /^(.+)\((\d+),\d+\): error (TS\d+): (.+)$/gm;
  let match;
  while ((match = re.exec(output)) !== null) {
    errors.push({
      file: match[1],
      line: Number(match[2]),
      code: match[3],
      message: match[4],
    });
  }
  return errors;
}

runScript(main, 'SDK smoke test crashed:');
