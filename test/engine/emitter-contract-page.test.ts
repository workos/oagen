import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PAGE = 'docs/architecture/emitter-contract.md';

/** One member of an interface: its name, and its declaration without comments. */
interface Member {
  name: string;
  /** `true` for a member with the optional mark: `outputDir?: string`. */
  optional: boolean;
  /** The text that the TypeScript printer gives: `outputDir?: string;`. */
  text: string;
}

/** One `interface` or one `function`, as the page shows it or as a source file declares it. */
interface Declaration {
  kind: 'interface' | 'function';
  /** The members of an interface, in the order of the declaration. */
  members: Member[];
  /** The signature of a function, without its body: `function planOperation(op: Operation): OperationPlan;`. */
  signature?: string;
}

/** A declaration of the page, with the source file that the page names for it. */
interface ShownDeclaration extends Declaration {
  name: string;
  /** The path of the nearest `Source:` line above the block. It is `undefined` when no such line is there. */
  source: string | undefined;
}

const printer = ts.createPrinter({ removeComments: true });

/**
 * The text of a node without its comments. Each string literal gets single
 * quotes: prettier writes double quotes in the page, and the code has single
 * quotes.
 */
function printed(node: ts.Node, file: ts.SourceFile): string {
  const oneQuoteStyle: ts.TransformerFactory<ts.Node> = (context) => (root) => {
    const visit = (child: ts.Node): ts.Node =>
      ts.isStringLiteral(child)
        ? context.factory.createStringLiteral(child.text, true)
        : ts.visitEachChild(child, visit, context);
    return ts.visitNode(root, visit) as ts.Node;
  };
  const result = ts.transform(node, [oneQuoteStyle]);
  const text = printer.printNode(ts.EmitHint.Unspecified, result.transformed[0], file);
  result.dispose();
  return text;
}

/** The interfaces and the functions that the statements of one file declare, by name. */
function declarationsOf(file: ts.SourceFile, exportedOnly: boolean): Map<string, Declaration> {
  const declarations = new Map<string, Declaration>();
  const add = (name: string, declaration: Declaration): void => {
    // A second declaration would hide the members of the first one from the test.
    if (declarations.has(name)) throw new Error(`${file.fileName} declares \`${name}\` two times.`);
    declarations.set(name, declaration);
  };
  for (const statement of file.statements) {
    const exported = ts.canHaveModifiers(statement)
      ? (ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false)
      : false;
    if (exportedOnly && !exported) continue;
    if (ts.isInterfaceDeclaration(statement)) {
      // The test compares the members that the declaration itself has.
      if (statement.heritageClauses?.length) {
        throw new Error(`The test does not read the members that \`${statement.name.text}\` inherits.`);
      }
      const members = statement.members.map((member) => {
        const text = printed(member, file);
        const optional = (ts.isPropertySignature(member) || ts.isMethodSignature(member)) && !!member.questionToken;
        // A member without a name (an index signature) has its text as its name.
        return { name: member.name ? member.name.getText(file) : text, optional, text };
      });
      add(statement.name.text, { kind: 'interface', members });
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      const signature = ts.factory.updateFunctionDeclaration(
        statement,
        undefined,
        statement.asteriskToken,
        statement.name,
        statement.typeParameters,
        statement.parameters,
        statement.type,
        undefined,
      );
      add(statement.name.text, { kind: 'function', members: [], signature: printed(signature, file) });
    }
  }
  return declarations;
}

/**
 * What the page shows. A `typescript` block holds the declarations. A line
 * `Source: \`path\`` names the file that declares the types of each block
 * below it, up to the next such line.
 */
function shownDeclarations(): ShownDeclaration[] {
  const lines = readFileSync(resolve(ROOT, PAGE), 'utf-8').split('\n');
  const shown: ShownDeclaration[] = [];
  let source: string | undefined;
  let block: string[] | undefined;
  for (const line of lines) {
    const text = line.trim();
    if (block) {
      if (text !== '```') {
        block.push(line);
        continue;
      }
      const file = ts.createSourceFile(`${PAGE}.ts`, block.join('\n'), ts.ScriptTarget.Latest, true);
      for (const [name, declaration] of declarationsOf(file, false)) shown.push({ name, source, ...declaration });
      block = undefined;
    } else if (text === '```typescript' || text === '```ts') {
      block = [];
    } else if (text.startsWith('Source: `') && text.endsWith('`')) {
      source = text.slice('Source: `'.length, -1);
    }
  }
  // A block without an end would hide each block below it from the test.
  if (block) throw new Error(`${PAGE} has a \`typescript\` block without an end.`);
  return shown;
}

const sourceFiles = new Map<string, Map<string, Declaration>>();

/** The declaration of the same name and kind that the source file of the page exports. */
function declaredFor(shown: ShownDeclaration): Declaration | undefined {
  if (shown.source === undefined) return undefined;
  if (!sourceFiles.has(shown.source)) {
    const path = resolve(ROOT, shown.source);
    const file = ts.createSourceFile(path, readFileSync(path, 'utf-8'), ts.ScriptTarget.Latest, true);
    sourceFiles.set(shown.source, declarationsOf(file, true));
  }
  const declared = sourceFiles.get(shown.source)!.get(shown.name);
  return declared?.kind === shown.kind ? declared : undefined;
}

/**
 * The fields that the table under "## Optional Context Fields" has a row
 * for, in the order of the table. A row names its field as code in its first
 * cell. The table ends at the first line that is not a row.
 */
function tableFields(): string[] {
  const lines = readFileSync(resolve(ROOT, PAGE), 'utf-8').split('\n');
  const heading = lines.indexOf('## Optional Context Fields');
  const header = lines.findIndex((line, index) => index > heading && line.startsWith('| Field '));
  if (heading === -1 || header === -1) return [];
  const fields: string[] = [];
  for (const line of lines.slice(header + 1)) {
    if (!line.startsWith('|')) break;
    const cell = line.split('|')[1].trim();
    if (cell.length > 2 && cell.startsWith('`') && cell.endsWith('`')) fields.push(cell.slice(1, -1));
  }
  return fields;
}

const shown = shownDeclarations();
const interfaces = shown.filter((declaration) => declaration.kind === 'interface');
const functions = shown.filter((declaration) => declaration.kind === 'function');

/** One value for each declaration of a list, by the name of the declaration. */
function byName<T>(declarations: ShownDeclaration[], valueOf: (declaration: ShownDeclaration) => T): Record<string, T> {
  return Object.fromEntries(declarations.map((declaration) => [declaration.name, valueOf(declaration)]));
}

// The page and the code must show the same types. A change that adds a field
// to a type must add it to the block of the page, and the block must not
// keep a field that the type does not have. The test holds no list of
// fields: it reads each `interface` and each `function` of the page.
describe('the declarations of docs/architecture/emitter-contract.md', () => {
  it('finds the blocks of the page, with EmitterContext', () => {
    // An empty list means that the test did not find the blocks.
    expect(interfaces.length).toBeGreaterThan(1);
    expect(interfaces.find((declaration) => declaration.name === 'EmitterContext')?.members.length).toBeGreaterThan(0);
    // A second block for one type would let the two blocks differ.
    expect(shown.map((declaration) => declaration.name).sort()).toEqual([...new Set(shown.map((d) => d.name))].sort());
  });

  it('names a source file for each declaration, and that file exports the declaration', () => {
    const found = byName(
      shown,
      (declaration) => `${declaration.source}: ${declaredFor(declaration) ? 'found' : 'absent'}`,
    );
    expect(found).toEqual(byName(shown, (declaration) => `${declaration.source}: found`));
  });

  it('shows each member of an interface, and no other member', () => {
    const names = (declaration: Declaration | undefined) => declaration?.members.map((member) => member.name).sort();
    expect(byName(interfaces, names)).toEqual(byName(interfaces, (declaration) => names(declaredFor(declaration))));
  });

  it('shows each member with the optional mark and the type of the code', () => {
    const texts = (declaration: Declaration | undefined) => declaration?.members.map((member) => member.text).sort();
    expect(byName(interfaces, texts)).toEqual(byName(interfaces, (declaration) => texts(declaredFor(declaration))));
  });

  it('has one table row for each optional field of EmitterContext, and no row for another field', () => {
    // The table says when the engine sets a field. A required field is always there and has no row.
    const context = interfaces.find((declaration) => declaration.name === 'EmitterContext');
    const optional = declaredFor(context!)
      ?.members.filter((member) => member.optional)
      .map((member) => member.name);
    const rows = tableFields();

    // An empty list means that the test did not find the type or the table.
    expect(optional?.length).toBeGreaterThan(0);
    expect(rows.length).toBeGreaterThan(0);
    expect([...rows].sort()).toEqual([...optional!].sort());
  });

  it('shows each function with the signature of the code', () => {
    const signature = (declaration: Declaration | undefined) => declaration?.signature;
    expect(byName(functions, signature)).toEqual(
      byName(functions, (declaration) => signature(declaredFor(declaration))),
    );
  });
});
