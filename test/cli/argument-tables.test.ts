import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The name that this file gives to the program itself, as the owner of the options of all commands. */
const PROGRAM = '(program)';

/** One `.option(…)` or `.requiredOption(…)` call of `src/cli/index.ts`. */
interface DeclaredOption {
  /** The first argument, as written: `--spec <path>`. */
  flags: string;
  /** `true` for `.requiredOption(…)`. */
  required: boolean;
  /** The default value, when the call has one as a literal. */
  defaultValue?: string;
}

/** One row of an argument table of `docs/cli.md`. A cell is `undefined` when the table has no such column. */
interface DocumentedOption {
  flags: string;
  required?: string;
  defaultValue?: string;
}

/** The name of the method that a call expression calls: `option` for `x.option(…)`. */
function calledMethod(node: ts.Node): string | undefined {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    ? node.expression.name.text
    : undefined;
}

/**
 * The command that an option call belongs to. The call is one link of a
 * chain: `program.command('generate').description(…).option(…)`. The chain
 * of the program itself starts with `new Command()`.
 */
function ownerOf(call: ts.CallExpression): string {
  let receiver = (call.expression as ts.PropertyAccessExpression).expression;
  for (;;) {
    if (ts.isNewExpression(receiver)) return PROGRAM;
    if (!ts.isCallExpression(receiver) || !ts.isPropertyAccessExpression(receiver.expression)) break;
    const [name] = receiver.arguments;
    if (calledMethod(receiver) === 'command' && name && ts.isStringLiteralLike(name)) return name.text;
    receiver = receiver.expression.expression;
  }
  // The test must not pass because it did not read a declaration.
  throw new Error(`The test cannot find the command of this call: ${call.getText().slice(0, 80)}`);
}

/**
 * The options that `src/cli/index.ts` declares, by command, in the order of
 * the file. A command without an option has an empty list.
 */
function declaredOptions(): Map<string, DeclaredOption[]> {
  const file = resolve(ROOT, 'src/cli/index.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true);
  const commands = new Map<string, DeclaredOption[]>();
  const optionsOf = (command: string): DeclaredOption[] => {
    if (!commands.has(command)) commands.set(command, []);
    return commands.get(command)!;
  };
  const visit = (node: ts.Node): void => {
    // The receiver of a call comes first in the file. Read it first, to keep that order.
    ts.forEachChild(node, visit);
    if (!ts.isCallExpression(node)) return;
    const method = calledMethod(node);
    const [first] = node.arguments;
    if (method === 'command' && first && ts.isStringLiteralLike(first)) optionsOf(first.text);
    // The test reads the two calls below only. It must learn each other call before the CLI uses it.
    if (method === 'addOption') throw new Error('The test does not read `.addOption(…)` calls.');
    if (method !== 'option' && method !== 'requiredOption') return;
    if (!first || !ts.isStringLiteralLike(first)) throw new Error(`An option without literal flags: ${node.getText()}`);
    // `.option(flags, description, defaultValue)`: the default value is the last of three or more arguments.
    const last = node.arguments.length > 2 ? node.arguments[node.arguments.length - 1] : undefined;
    const literal = last && (ts.isStringLiteralLike(last) || ts.isNumericLiteral(last)) ? last.text : undefined;
    optionsOf(ownerOf(node)).push({
      flags: first.text,
      required: method === 'requiredOption',
      ...(literal !== undefined ? { defaultValue: literal } : {}),
    });
  };
  visit(source);
  return commands;
}

/** The cells of one table line. A `\|` in a cell does not end the cell. */
function cellsOf(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  for (let index = 0; index < line.length; index++) {
    if (line[index] === '\\' && line[index + 1] === '|') {
      cell += '|';
      index++;
    } else if (line[index] === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += line[index];
    }
  }
  // The text before the first `|` is not a cell. The text after the last `|` is empty.
  return cells.slice(1);
}

/** The text of a cell that is one code span, or the cell as written. */
function codeOf(cell: string): string {
  return cell.length > 2 && cell.startsWith('`') && cell.endsWith('`') ? cell.slice(1, -1) : cell;
}

/**
 * What `docs/cli.md` documents. A section `## \`oagen <command>\`` holds the
 * argument table of that command: the table with `Argument` in its first
 * header cell. The table ends at the first line that is not a row. A section
 * `## \`--flag\`` documents an option of the program itself.
 */
function documentedOptions(): Map<string, DocumentedOption[]> {
  const lines = readFileSync(resolve(ROOT, 'docs/cli.md'), 'utf-8').split('\n');
  const sections = new Map<string, DocumentedOption[]>([[PROGRAM, []]]);
  let rows: DocumentedOption[] | undefined;
  let columns: string[] | undefined;
  for (const line of lines) {
    if (line.startsWith('## ')) {
      const title = codeOf(line.slice(3).trim());
      rows = undefined;
      columns = undefined;
      if (title.startsWith('oagen ')) {
        const command = title.slice('oagen '.length);
        // A second section would hide the rows of the first one from the test.
        if (sections.has(command)) throw new Error(`docs/cli.md has two sections for \`oagen ${command}\`.`);
        rows = [];
        sections.set(command, rows);
      } else if (title.startsWith('--')) {
        sections.get(PROGRAM)!.push({ flags: title });
      }
      continue;
    }
    if (!line.startsWith('|')) {
      columns = undefined;
      continue;
    }
    const cells = cellsOf(line);
    if (!columns) {
      if (rows && cells[0] === 'Argument') columns = cells;
      continue;
    }
    // The line below the header holds dashes only.
    if (cells.every((cell) => cell.length > 0 && cell.split('-').join('') === '')) continue;
    const cellOf = (column: string): string | undefined =>
      columns!.includes(column) ? cells[columns!.indexOf(column)] : undefined;
    rows!.push({ flags: codeOf(cells[0]), required: cellOf('Required'), defaultValue: cellOf('Default') });
  }
  return sections;
}

const declared = declaredOptions();
const documented = documentedOptions();

/** The flags of each command, sorted: the order of the rows is free. The program itself is not a command. */
function flagsByCommand(options: Map<string, { flags: string }[]>): Record<string, string[]> {
  return Object.fromEntries(
    [...options]
      .filter(([command]) => command !== PROGRAM)
      .map(([command, list]) => [command, list.map((o) => o.flags).sort()]),
  );
}

// The tables and the declarations must name the same options. A change that
// adds an option to a command must add its row, and a row must not stay for a
// removed option. The test holds no list of commands and no list of options.
describe('the argument tables of docs/cli.md', () => {
  it('finds the commands and the options of src/cli/index.ts', () => {
    // An empty list means that the test did not find the declarations.
    expect(declared.size).toBeGreaterThan(1);
    expect(declared.get('generate')?.length).toBeGreaterThan(0);
    expect(declared.get(PROGRAM)?.length).toBeGreaterThan(0);
  });

  it('has one section for each command, and no section for another command', () => {
    expect([...documented.keys()].sort()).toEqual([...declared.keys()].sort());
  });

  it('has one row for each option of a command, and no row for another option', () => {
    expect(flagsByCommand(documented)).toEqual(flagsByCommand(declared));
  });

  it('has one section for each option of the program itself, and no section for another option', () => {
    // Such an option has no row: its section has its flags as the title (`## \`--config <path>\``).
    const flags = (options: Map<string, { flags: string }[]>) =>
      options
        .get(PROGRAM)
        ?.map((o) => o.flags)
        .sort();
    expect(flags(documented)).toEqual(flags(declared));
  });

  it('says "Yes" in the Required column for a required option, and "No" for each other option', () => {
    const cells: Record<string, string | undefined> = {};
    const expected: Record<string, string> = {};
    for (const [command, options] of declared) {
      if (command === PROGRAM) continue;
      for (const option of options) {
        const row = documented.get(command)?.find((r) => r.flags === option.flags);
        cells[`${command} ${option.flags}`] = row?.required;
        expected[`${command} ${option.flags}`] = option.required ? 'Yes' : 'No';
      }
    }
    expect(cells).toEqual(expected);
  });

  it('gives the declared default of an option in the Default column', () => {
    const cells: Record<string, string | undefined> = {};
    const expected: Record<string, string> = {};
    for (const [command, options] of declared) {
      if (command === PROGRAM) continue;
      for (const option of options) {
        if (option.defaultValue === undefined) continue;
        const row = documented.get(command)?.find((r) => r.flags === option.flags);
        cells[`${command} ${option.flags}`] = row?.defaultValue;
        expected[`${command} ${option.flags}`] = `\`${option.defaultValue}\``;
      }
    }
    // An empty list means that the test did not find a default.
    expect(Object.keys(expected).length).toBeGreaterThan(0);
    expect(cells).toEqual(expected);
  });
});
