/** Python source parser — tree-sitter-based extraction of classes, type aliases, and symbols. */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import type { SyntaxNode } from 'tree-sitter';
import { safeParse } from '../../utils/tree-sitter.js';
import { readDataclassInit } from './python-dataclass.js';
import { moduleScopeOf } from './python-module-scope.js';
import { moduleNamesOf } from './python-sdk-names.js';
import type { PythonDataclassInit } from './python-dataclass.js';
import type { AnnotationSyntax, ModuleScope } from './python-module-scope.js';
import type { PythonModuleNames } from './python-sdk-names.js';

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

export interface PythonField {
  name: string;
  type: string;
  hasDefault: boolean;
  /**
   * What the annotation tells about the field as a key of a `TypedDict`
   * (PEP 655). `true`: the annotation has `Required[...]`. `false`: it has
   * `NotRequired[...]`. Absent: it has neither, and the `total` of the class
   * gives the answer (see `keyRequirement`). The parser reads this for each
   * annotated field. Only a `TypedDict` uses it.
   */
  required?: boolean;
}

export interface PythonMethod {
  name: string;
  params: {
    name: string;
    type: string;
    optional: boolean;
    passingStyle?: 'positional' | 'keyword' | 'keyword_or_positional';
  }[];
  returnType: string;
  isAsync: boolean;
  isProperty: boolean;
  isClassMethod: boolean;
  isStaticMethod: boolean;
}

export interface PythonClass {
  name: string;
  /** The bases that are a plain name or a dotted name, each as the source
   *  has it. A base with type arguments is not in this list (see `baseNames`). */
  bases: string[];
  /**
   * The declaration name of each base, in source order. A name has no module
   * prefix and no type arguments: `typing.TypedDict` gives `TypedDict`, and
   * `Box[int]` gives `Box`. An import alias gives the imported name: with
   * `from typing import TypedDict as TD`, `TD` gives `TypedDict`. `undefined`
   * for a base that is not a name (`*bases`, a call).
   */
  baseNames: (string | undefined)[];
  /**
   * The value of `total=` in the class statement (PEP 589). `true` or `false`
   * for the literal. `'unknown'` when the source does not give a literal
   * (`total=FLAG`, `**options`). Absent when the statement has no `total`,
   * which `TypedDict` reads as `total=True`.
   */
  total?: boolean | 'unknown';
  fields: PythonField[];
  /**
   * The `__init__` that `dataclasses.dataclass` writes for the class. Absent
   * when the class is no such dataclass, and when the source does not give
   * the parameters for sure (see `readDataclassInit`).
   */
  dataclassInit?: PythonDataclassInit;
  methods: PythonMethod[];
  decorators: string[];
  sourceFile: string;
}

export interface PythonTypeAlias {
  name: string;
  value: string;
  sourceFile: string;
}

export interface PythonImport {
  names: string[];
  sourceFile: string;
}

// ---------------------------------------------------------------------------
// Shared parser instance
// ---------------------------------------------------------------------------

const pythonParser = new Parser();
pythonParser.setLanguage(Python);

// ---------------------------------------------------------------------------
// File walker
// ---------------------------------------------------------------------------

export function walkPythonFiles(dir: string): string[] {
  const results: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return results;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    let stat;
    try {
      stat = statSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (
        entry.startsWith('.') ||
        entry === '__pycache__' ||
        entry === 'tests' ||
        entry === 'test' ||
        entry === 'node_modules'
      )
        continue;
      results.push(...walkPythonFiles(fullPath));
    } else if (entry.endsWith('.py')) {
      // Skip test files
      if (entry.endsWith('_test.py') || entry.startsWith('test_')) continue;
      // Skip dunder modules (but include __init__.py). Single-underscore files
      // like `_resource.py` or `_client.py` are an internal-by-convention
      // pattern whose symbols get re-exported via `__init__.py`, so they carry
      // public API surface and must be walked.
      if (entry.startsWith('__') && entry !== '__init__.py') continue;
      results.push(fullPath);
    }
  }
  return results.sort();
}

/** Find the Python source root (prefers `src/`, falls back to top-level package). */
/** True if a directory looks like a Python package (has __init__.py or .py files). */
function isPythonPackageDir(dir: string): boolean {
  try {
    statSync(join(dir, '__init__.py'));
    return true;
  } catch {
    // no __init__.py — check for .py files as a fallback
    // (generated output may omit __init__.py when it's hand-maintained)
  }
  try {
    const entries = readdirSync(dir);
    return entries.some((e) => e.endsWith('.py'));
  } catch {
    return false;
  }
}

export function findPythonSourceRoot(sdkPath: string): string | null {
  // Strategy 1: src/ directory
  const srcDir = join(sdkPath, 'src');
  try {
    const stat = statSync(srcDir);
    if (stat.isDirectory()) {
      const entries = readdirSync(srcDir);
      for (const entry of entries) {
        const pkgDir = join(srcDir, entry);
        try {
          const pkgStat = statSync(pkgDir);
          if (pkgStat.isDirectory() && isPythonPackageDir(pkgDir)) {
            return srcDir;
          }
        } catch {
          continue;
        }
      }
    }
  } catch {
    // no src/, continue
  }

  // Strategy 2: top-level package directory
  try {
    const entries = readdirSync(sdkPath);
    for (const entry of entries) {
      if (entry.startsWith('.') || entry === 'tests' || entry === 'test' || entry === 'node_modules') continue;
      const pkgDir = join(sdkPath, entry);
      try {
        const pkgStat = statSync(pkgDir);
        if (pkgStat.isDirectory() && isPythonPackageDir(pkgDir)) {
          return sdkPath;
        }
      } catch {
        continue;
      }
    }
  } catch {
    // can't read sdkPath
  }

  return null;
}

/** Get all decorator names from a decorated_definition or class_definition. */
function getDecorators(node: SyntaxNode): string[] {
  const decorators: string[] = [];
  // Decorated definition wraps the class or function
  if (node.type === 'decorated_definition') {
    for (const child of node.namedChildren) {
      if (child.type === 'decorator') {
        const exprNode = child.namedChildren[0];
        if (exprNode) decorators.push(exprNode.text);
      }
    }
  }
  return decorators;
}

/** Extract base class names from a class definition's argument_list. */
function getBaseClasses(classNode: SyntaxNode): string[] {
  const bases: string[] = [];
  const argList = classNode.childForFieldName('superclasses');
  if (!argList) return bases;

  for (const child of argList.namedChildren) {
    if (child.type === 'identifier' || child.type === 'attribute') {
      bases.push(child.text);
    } else if (child.type === 'keyword_argument') {
      // skip keyword arguments like total=False
    }
  }
  return bases;
}

/**
 * The import aliases of a module: each alias with the imported name.
 * `from typing import NotRequired as NR` gives `NR` → `NotRequired`.
 */
type ImportAliases = ReadonlyMap<string, string>;

/**
 * Collects each `from … import name as alias` that binds a name of the
 * module: at the top level, in `if TYPE_CHECKING:`, in a `try` block with a
 * `typing_extensions` fallback. An import in a function or in a class body
 * binds no module name, and the function does not read it.
 */
function extractImportAliases(tree: Parser.Tree): Map<string, string> {
  const aliases = new Map<string, string>();
  const pending: SyntaxNode[] = [tree.rootNode];
  while (pending.length > 0) {
    for (const child of pending.pop()!.namedChildren) {
      if (child.type === 'import_from_statement') {
        for (const imported of child.childrenForFieldName('name')) {
          if (imported.type !== 'aliased_import') continue;
          const name = imported.childForFieldName('name');
          const alias = imported.childForFieldName('alias');
          if (name && alias) aliases.set(alias.text, name.text);
        }
      } else if (
        child.type !== 'function_definition' &&
        child.type !== 'class_definition' &&
        child.type !== 'decorated_definition'
      ) {
        pending.push(child);
      }
    }
  }
  return aliases;
}

const isNotComment = (node: SyntaxNode): boolean => node.type !== 'comment';

/** Returns the node without parentheses and without the `type` node that the
 *  grammar puts around an annotation: `(NotRequired[str])` gives `NotRequired[str]`. */
function withoutParentheses(node: SyntaxNode): SyntaxNode {
  let inner = node;
  // Each step moves to a child node, so the loop stops.
  while (inner.type === 'type' || inner.type === 'parenthesized_expression') {
    const children = inner.namedChildren.filter(isNotComment);
    if (children.length !== 1) break;
    inner = children[0];
  }
  return inner;
}

/**
 * Returns the name of the declaration that an expression refers to: a class
 * or a form of `typing`. A dotted name gives its last segment
 * (`typing.TypedDict`, `t.NotRequired`, `models.Owner`). A plain name gives
 * the imported name when the module has an alias for it (`aliases`).
 * Returns undefined when the expression is not a name.
 */
function declaredName(node: SyntaxNode, aliases: ImportAliases): string | undefined {
  if (node.type === 'identifier') return aliases.get(node.text) ?? node.text;
  if (node.type === 'attribute') return node.childForFieldName('attribute')?.text;
  return undefined;
}

/**
 * Reads a name with arguments in square brackets: `Name[first, second]`.
 * Returns the name as `declaredName` reads it, and the arguments. The
 * grammar has two nodes for this. A plain name in an annotation is a
 * `generic_type`. Each other position gives a `subscript`: a dotted name, a
 * base class, a quoted annotation.
 */
function subscriptOf(node: SyntaxNode, aliases: ImportAliases): { name: string; arguments: SyntaxNode[] } | undefined {
  let head: SyntaxNode | null | undefined;
  let args: SyntaxNode[] | undefined;
  if (node.type === 'generic_type') {
    const [first, parameters] = node.namedChildren.filter(isNotComment);
    head = first;
    args = parameters?.type === 'type_parameter' ? parameters.namedChildren : undefined;
  } else if (node.type === 'subscript') {
    head = node.childForFieldName('value');
    args = node.childrenForFieldName('subscript');
  }
  const name = head ? declaredName(head, aliases) : undefined;
  if (name === undefined || args === undefined) return undefined;
  return { name, arguments: args.filter((argument) => argument.isNamed && isNotComment(argument)) };
}

/** The string prefixes that a forward reference can have: none, `r` and `u`.
 *  With `f` or `b`, the string is not the text of an annotation. */
const FORWARD_REFERENCE_PREFIXES = new Set(['', 'r', 'u']);

/**
 * Returns the expression in a quoted annotation: `"NotRequired[str]"`. A type
 * checker reads such an annotation as it reads the text without the quotes.
 * Returns undefined when the string is not a forward reference: it has a
 * different prefix (`f"…"`, `b"…"`), an escape or more than one part, or its
 * content is not one expression.
 */
function quotedExpression(node: SyntaxNode): SyntaxNode | undefined {
  const parts = node.namedChildren;
  if (parts.length !== 3) return undefined;
  const [start, content, end] = parts;
  if (start.type !== 'string_start' || content.type !== 'string_content' || end.type !== 'string_end') {
    return undefined;
  }
  // The start of the string is the prefix, then the same quotes as the end.
  if (!start.text.endsWith(end.text)) return undefined;
  const prefix = start.text.slice(0, start.text.length - end.text.length).toLowerCase();
  // An escape and an interpolation are child nodes of the content.
  if (!FORWARD_REFERENCE_PREFIXES.has(prefix) || content.namedChildCount > 0) return undefined;
  const tree = safeParse(pythonParser, content.text.trim());
  const statements = tree.rootNode.namedChildren;
  if (tree.rootNode.hasError || statements.length !== 1 || statements[0].type !== 'expression_statement') {
    return undefined;
  }
  const expressions = statements[0].namedChildren;
  return expressions.length === 1 ? expressions[0] : undefined;
}

/**
 * Returns what the annotation of a key tells about the key (PEP 655): `true`
 * for `Required[...]`, `false` for `NotRequired[...]`, undefined for neither.
 *
 * This is the only reader of the forms that `typing` puts around the type of
 * a key. It reads them as `typing` does, from the outer form to the inner
 * form. It goes through `Annotated[T, …]` (the type is the first argument)
 * and `ReadOnly[T]` (PEP 705), in each order. It stops at the first node
 * that is not one of the four forms. Thus
 * `Annotated[NotRequired[str], "doc"]`, `NotRequired[Annotated[str, "doc"]]`
 * and `ReadOnly[NotRequired[str]]` give `false`. `list[NotRequired[str]]`
 * gives undefined: a form below a type tells nothing about the key. When a
 * key has the two forms, `Required` gives the answer, as in `typing`.
 *
 * The function identifies each form by the name of its declaration
 * (`declaredName`). Thus `typing.NotRequired`,
 * `typing_extensions.NotRequired`, `t.NotRequired` and an alias
 * (`NotRequired as NR`) are the same form. The function reads a quoted
 * annotation as its content (`quotedExpression`).
 */
function keyRequirement(annotation: SyntaxNode, aliases: ImportAliases): boolean | undefined {
  let required = false;
  let notRequired = false;
  let node: SyntaxNode | undefined = annotation;
  // Each step moves to an inner node, or to the expression in a string. The
  // expression is shorter than the string, so the loop stops.
  while (node !== undefined) {
    node = withoutParentheses(node);
    if (node.type === 'string') {
      node = quotedExpression(node);
      continue;
    }
    const subscript = subscriptOf(node, aliases);
    if (subscript === undefined) break;
    if (subscript.name === 'Annotated') {
      node = subscript.arguments[0];
      continue;
    }
    if (subscript.arguments.length !== 1) break;
    if (subscript.name === 'Required') required = true;
    else if (subscript.name === 'NotRequired') notRequired = true;
    else if (subscript.name !== 'ReadOnly') break;
    node = subscript.arguments[0];
  }
  if (required) return true;
  return notRequired ? false : undefined;
}

/** Returns the declaration name of each base of a class statement, in source
 *  order (see `PythonClass.baseNames`). */
function getBaseNames(classNode: SyntaxNode, aliases: ImportAliases): (string | undefined)[] {
  const names: (string | undefined)[] = [];
  for (const child of classNode.childForFieldName('superclasses')?.namedChildren ?? []) {
    if (child.type === 'comment' || child.type === 'keyword_argument' || child.type === 'dictionary_splat') continue;
    const base = withoutParentheses(child);
    names.push(subscriptOf(base, aliases)?.name ?? declaredName(base, aliases));
  }
  return names;
}

/** Returns the value of `total=` in a class statement (see `PythonClass.total`). */
function getTotal(classNode: SyntaxNode): boolean | 'unknown' | undefined {
  let stated: boolean | 'unknown' | undefined;
  let hasKeywordSplat = false;
  for (const child of classNode.childForFieldName('superclasses')?.namedChildren ?? []) {
    // `**options` can contain a `total` that the source does not show.
    if (child.type === 'dictionary_splat') hasKeywordSplat = true;
    if (child.type !== 'keyword_argument' || child.childForFieldName('name')?.text !== 'total') continue;
    const value = child.childForFieldName('value');
    const literal = value ? withoutParentheses(value).type : undefined;
    if (literal === 'true') stated = true;
    else if (literal === 'false') stated = false;
    else stated = 'unknown';
  }
  return stated ?? (hasKeywordSplat ? 'unknown' : undefined);
}

/** Extract annotated fields from a class body. */
function extractClassFields(bodyNode: SyntaxNode, aliases: ImportAliases): PythonField[] {
  const fields: PythonField[] = [];

  for (const child of bodyNode.namedChildren) {
    if (child.type !== 'expression_statement') continue;

    const stmtChild = child.namedChildren[0];
    if (!stmtChild || stmtChild.type !== 'assignment') continue;

    const left = stmtChild.childForFieldName('left');
    const typeNode = stmtChild.childForFieldName('type');

    // Must be an annotated assignment (has a type annotation)
    if (!left || !typeNode) continue;
    // Only simple identifier on left side (not tuple unpacking, etc.)
    if (left.type !== 'identifier') continue;

    const right = stmtChild.childForFieldName('right');
    const required = keyRequirement(typeNode, aliases);

    fields.push({
      name: left.text,
      type: typeNode.text,
      hasDefault: right !== null,
      ...(required !== undefined ? { required } : {}),
    });
  }
  return fields;
}

/** Extract methods from a class body. */
function extractClassMethods(bodyNode: SyntaxNode): PythonMethod[] {
  const methods: PythonMethod[] = [];

  for (const child of bodyNode.namedChildren) {
    let funcNode: SyntaxNode | null = null;
    let decorators: string[] = [];

    if (child.type === 'decorated_definition') {
      decorators = getDecorators(child);
      // The actual function/class is the last named child
      funcNode = child.namedChildren.find((c) => c.type === 'function_definition') || null;
    } else if (child.type === 'function_definition') {
      funcNode = child;
    }

    if (!funcNode) continue;

    const nameNode = funcNode.childForFieldName('name');
    if (!nameNode) continue;
    const methodName = nameNode.text;

    // Skip private methods (starting with _) but keep __init__
    if (methodName.startsWith('_') && methodName !== '__init__') continue;

    const isAsync = funcNode.namedChildren.some((c) => c.type === 'async');
    const isProperty = decorators.includes('property');
    const isClassMethod = decorators.includes('classmethod');
    const isStaticMethod = decorators.includes('staticmethod');

    // Extract parameters
    const paramsNode = funcNode.childForFieldName('parameters');
    const params = extractFunctionParams(paramsNode, isStaticMethod || isClassMethod);

    // Extract return type
    const returnTypeNode = funcNode.childForFieldName('return_type');
    const returnType = returnTypeNode ? returnTypeNode.text : '';

    methods.push({
      name: methodName,
      params,
      returnType,
      isAsync,
      isProperty,
      isClassMethod,
      isStaticMethod,
    });
  }

  return methods;
}

/** Extract parameters from a function's parameter list. */
function extractFunctionParams(
  paramsNode: SyntaxNode | null,
  skipFirst: boolean,
): {
  name: string;
  type: string;
  optional: boolean;
  passingStyle?: 'positional' | 'keyword' | 'keyword_or_positional';
}[] {
  if (!paramsNode) return [];
  const params: {
    name: string;
    type: string;
    optional: boolean;
    passingStyle?: 'positional' | 'keyword' | 'keyword_or_positional';
  }[] = [];
  let skippedFirst = false;
  let seenStarMarker = false;

  for (const child of paramsNode.namedChildren) {
    // Skip `self` or `cls` parameter
    if (!skippedFirst && !skipFirst && child.type === 'identifier' && (child.text === 'self' || child.text === 'cls')) {
      skippedFirst = true;
      continue;
    }
    if (!skippedFirst && !skipFirst && child.type === 'typed_parameter' && child.namedChildren[0]?.text === 'self') {
      skippedFirst = true;
      continue;
    }

    // `*` separator in parameters (keyword-only marker)
    if (child.text === '*') {
      seenStarMarker = true;
      continue;
    }

    // *args — variadic positional (also marks subsequent params as keyword-only)
    if (child.type === 'list_splat_pattern') {
      seenStarMarker = true;
      const nameNode = child.namedChildren.find((c: SyntaxNode) => c.type === 'identifier');
      params.push({
        name: nameNode ? `*${nameNode.text}` : '*args',
        type: '',
        optional: true,
        passingStyle: 'positional',
      });
      continue;
    }

    // **kwargs — variadic keyword
    if (child.type === 'dictionary_splat_pattern') {
      const nameNode = child.namedChildren.find((c: SyntaxNode) => c.type === 'identifier');
      params.push({
        name: nameNode ? `**${nameNode.text}` : '**kwargs',
        type: '',
        optional: true,
        passingStyle: 'keyword',
      });
      continue;
    }

    const passingStyle = seenStarMarker ? ('keyword' as const) : ('keyword_or_positional' as const);

    if (child.type === 'typed_parameter') {
      const nameNode = child.namedChildren.find((c) => c.type === 'identifier');
      const typeNode = child.childForFieldName('type');
      if (nameNode) {
        params.push({
          name: nameNode.text,
          type: typeNode ? typeNode.text : '',
          optional: false,
          passingStyle,
        });
      }
    } else if (child.type === 'typed_default_parameter') {
      const nameNode = child.childForFieldName('name');
      const typeNode = child.childForFieldName('type');
      if (nameNode) {
        params.push({
          name: nameNode.text,
          type: typeNode ? typeNode.text : '',
          optional: true,
          passingStyle,
        });
      }
    } else if (child.type === 'default_parameter') {
      const nameNode = child.childForFieldName('name');
      if (nameNode) {
        params.push({
          name: nameNode.text,
          type: '',
          optional: true,
          passingStyle,
        });
      }
    } else if (child.type === 'identifier') {
      params.push({
        name: child.text,
        type: '',
        optional: false,
        passingStyle,
      });
    }
  }

  return params;
}

/** Extract module-level type aliases (e.g., FooType = Literal["a", "b"]). */
function extractTypeAliases(tree: Parser.Tree, sourceFile: string): PythonTypeAlias[] {
  const aliases: PythonTypeAlias[] = [];

  for (const node of tree.rootNode.namedChildren) {
    // type alias statement (Python 3.12+): type X = ...
    if (node.type === 'type_alias_statement') {
      const nameNode = node.childForFieldName('name');
      const valueNode = node.childForFieldName('value');
      if (nameNode && valueNode) {
        aliases.push({ name: nameNode.text, value: valueNode.text, sourceFile });
      }
      continue;
    }

    // Assignment: X = Literal[...] or X = "SomeResource[...]"
    if (node.type === 'expression_statement') {
      const inner = node.namedChildren[0];
      if (!inner || inner.type !== 'assignment') continue;

      const left = inner.childForFieldName('left');
      const right = inner.childForFieldName('right');
      if (!left || !right) continue;

      // Only consider simple name assignments (not a: type = value)
      if (left.type !== 'identifier') continue;

      const name = left.text;
      // Skip private names and dunder names
      if (name.startsWith('_')) continue;
      // Skip ALL_CAPS constants that are not type aliases
      if (/^[A-Z][A-Z_0-9]*$/.test(name)) continue;

      const value = right.text;

      // Only take subscript expressions (Literal[...], SomeResource[...], etc.)
      // or string literals that look like type aliases
      if (right.type === 'subscript' || (right.type === 'string' && value.includes('['))) {
        // For string literals, strip quotes
        let cleanValue = value;
        if (right.type === 'string') {
          cleanValue = value.replace(/^["']|["']$/g, '');
        }
        aliases.push({ name, value: cleanValue, sourceFile });
      }
    }
  }

  return aliases;
}

/** Extract __all__ exports from a module. */
function extractAllExports(tree: Parser.Tree): string[] {
  const exports: string[] = [];

  for (const node of tree.rootNode.namedChildren) {
    if (node.type !== 'expression_statement') continue;
    const inner = node.namedChildren[0];
    if (!inner || inner.type !== 'assignment') continue;

    const left = inner.childForFieldName('left');
    const right = inner.childForFieldName('right');
    if (!left || !right) continue;
    if (left.text !== '__all__') continue;

    // __all__ = ["Foo", "Bar"]
    if (right.type === 'list') {
      for (const elem of right.namedChildren) {
        if (elem.type === 'string') {
          const text = elem.text.replace(/^["']|["']$/g, '');
          exports.push(text);
        }
      }
    }
  }

  return exports;
}

/** The readers of an annotation that `readDataclassInit` shares with the readers of this file. */
const ANNOTATION_SYNTAX: AnnotationSyntax = { withoutParentheses, quotedExpression };

function extractClassesFromTree(tree: Parser.Tree, sourceFile: string, scope: ModuleScope): PythonClass[] {
  const classes: PythonClass[] = [];
  const aliases = extractImportAliases(tree);

  for (const node of tree.rootNode.namedChildren) {
    let classNode: SyntaxNode | null = null;
    let decorators: string[] = [];
    let decoratorNodes: SyntaxNode[] = [];

    if (node.type === 'decorated_definition') {
      decorators = getDecorators(node);
      decoratorNodes = node.namedChildren.filter((c) => c.type === 'decorator');
      classNode = node.namedChildren.find((c) => c.type === 'class_definition') || null;
    } else if (node.type === 'class_definition') {
      classNode = node;
    }

    if (!classNode) continue;

    const nameNode = classNode.childForFieldName('name');
    if (!nameNode) continue;
    const className = nameNode.text;

    const bases = getBaseClasses(classNode);
    const total = getTotal(classNode);
    const statement = {
      name: className,
      bases,
      baseNames: getBaseNames(classNode, aliases),
      ...(total !== undefined ? { total } : {}),
    };

    const bodyNode = classNode.childForFieldName('body');
    if (!bodyNode) {
      classes.push({ ...statement, fields: [], methods: [], decorators, sourceFile });
      continue;
    }

    const fields = extractClassFields(bodyNode, aliases);
    const dataclassInit = readDataclassInit(decoratorNodes, classNode, scope, ANNOTATION_SYNTAX);
    const methods = extractClassMethods(bodyNode);

    classes.push({
      ...statement,
      fields,
      ...(dataclassInit ? { dataclassInit } : {}),
      methods,
      decorators,
      sourceFile,
    });
  }

  return classes;
}

// ---------------------------------------------------------------------------
// Full file parser
// ---------------------------------------------------------------------------

export interface ParsedPythonFile {
  classes: PythonClass[];
  typeAliases: PythonTypeAlias[];
  allExports: string[];
  /** What the names of the module tell the reader of a dataclass of another module. */
  moduleNames: PythonModuleNames;
  sourceFile: string;
}

/** Parse a single Python source file and return all extracted symbols. */
export function parsePythonFile(filePath: string, sdkPath: string): ParsedPythonFile {
  const source = readFileSync(filePath, 'utf-8');
  const relPath = relative(sdkPath, filePath);
  const tree = safeParse(pythonParser, source);

  const scope = moduleScopeOf(tree);
  const classes = extractClassesFromTree(tree, relPath, scope);
  const typeAliases = extractTypeAliases(tree, relPath);
  const allExports = extractAllExports(tree);
  const moduleNames = moduleNamesOf(scope, ANNOTATION_SYNTAX);

  return { classes, typeAliases, allExports, moduleNames, sourceFile: relPath };
}
