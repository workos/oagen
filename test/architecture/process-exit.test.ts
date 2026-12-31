import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const src = resolve(import.meta.dirname, '../../src');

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
