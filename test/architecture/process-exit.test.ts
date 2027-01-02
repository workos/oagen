import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const src = resolve(import.meta.dirname, '../../src');
const scripts = resolve(import.meta.dirname, '../../scripts');

/** Tell if the source text reads `process.exit`, in a call or as a value. */
function usesProcessExit(path: string): boolean {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  const found = (node: ts.Node): boolean =>
    (ts.isPropertyAccessExpression(node) && node.expression.getText(file) === 'process' && node.name.text === 'exit') ||
    ts.forEachChild(node, found) === true;
  return found(file);
}

// `process.exit` drops the output that is not yet in a pipe. `exitProcess`
// waits for stdout and stderr first, so each exit goes through it (#1060).
it('uses process.exit only in src/cli/exit.ts', () => {
  const users = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && usesProcessExit(join(src, name)))
    .map((name) => name.replaceAll('\\', '/'));
  expect(users).toEqual(['cli/exit.ts']);
});

/** The name of the function that contains each read of `process.exit` in the file. */
function exitSites(path: string): string[] {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const sites: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.expression.getText(file) === 'process' &&
      node.name.text === 'exit'
    ) {
      const owner = ts.findAncestor(node, ts.isFunctionDeclaration);
      sites.push(owner?.name?.text ?? '(top level)');
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return sites;
}

// A smoke script stops through `runScript` of `scripts/smoke/run.ts`, which
// exits through `exitProcess` (#1060). One read of `process.exit` stays:
// `parseCliArgs` of `scripts/smoke/shared.ts`. That function is public API
// (`@workos/oagen/smoke`), and the smoke runners of other repositories call
// it. `exitProcess` returns before the exit, so it cannot stop such a caller.
// The function prints one line to stderr before the exit, and it is the
// first step of a script. Thus the exit drops no report.
//
// The check does not read a smoke runner (`sdk-<lang>.ts`). The runners are
// files of the emitter projects, and a contributor can have one in
// `scripts/smoke`, beside `sdk-test.ts`.
it('uses process.exit in scripts/ only in parseCliArgs of smoke/shared.ts', () => {
  const runner = /^sdk-(?!test\.ts$).+\.ts$/;
  const sites = readdirSync(scripts, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !runner.test(basename(name)))
    .flatMap((name) => exitSites(join(scripts, name)).map((site) => `${name.replaceAll('\\', '/')}: ${site}`));
  expect(sites).toEqual(['smoke/shared.ts: parseCliArgs']);
});
