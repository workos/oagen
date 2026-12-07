import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The keys that `OagenConfig` declares, in the order of the type. */
function configKeys(): string[] {
  const file = resolve(ROOT, 'src/cli/config-loader.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true);
  const keys: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== 'OagenConfig') continue;
    for (const member of statement.members) {
      if (member.name && ts.isIdentifier(member.name)) keys.push(member.name.text);
    }
  }
  return keys;
}

/**
 * The keys that the table under "### Options" of `docs/cli.md` has a row
 * for, in the order of the table. A row names its key as code in its first
 * cell. The table ends at the first line that is not a row.
 */
function tableKeys(): string[] {
  const lines = readFileSync(resolve(ROOT, 'docs/cli.md'), 'utf-8').split('\n');
  const heading = lines.indexOf('### Options');
  const header = lines.findIndex((line, index) => index > heading && line.startsWith('| Key '));
  if (heading === -1 || header === -1) return [];
  const keys: string[] = [];
  for (const line of lines.slice(header + 1)) {
    if (!line.startsWith('|')) break;
    const cell = line.split('|')[1].trim();
    if (cell.length > 2 && cell.startsWith('`') && cell.endsWith('`')) keys.push(cell.slice(1, -1));
  }
  return keys;
}

// The table and the type must name the same keys. A change that adds a key
// to the type must add its row, and a row must not stay for a removed key.
// The order of the rows is free.
describe('the config table of docs/cli.md', () => {
  it('has one row for each key of OagenConfig, and no row for another key', () => {
    const keys = configKeys();
    const rows = tableKeys();

    // An empty list means that the test did not find the type.
    expect(keys.length).toBeGreaterThan(0);
    expect([...rows].sort()).toEqual([...keys].sort());
  });
});
