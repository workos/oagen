/**
 * Reads the `__init__` that `dataclasses.dataclass` writes for a class, for
 * `ApiInterface.constructorParams`.
 *
 * That key is the whole constructor, exact, or it is absent. So this reader
 * answers only for a class that it reads as Python does, and it gives no
 * answer for each other class:
 *
 * - It resolves each name through the statements of the module, as Python
 *   does, and not by its spelling (`python-module-scope.ts`).
 * - It records each name that it takes from another module
 *   (`PythonExternalNames`). `PythonSdkNames` decides with each module of the
 *   SDK in view.
 * - A value is the default of a field only when it is a plain value for sure
 *   (`valueKind`). A `field(...)` call says it with its arguments.
 */
import type { SyntaxNode } from 'tree-sitter';
import type { AnnotationSyntax, ModuleScope, PythonExternalNames, Reader } from './python-module-scope.js';
import {
  ExternalNames,
  NO_NAMES,
  hasWalrus,
  isDottedName,
  isInInnerScope,
  isTypeValue,
  resolveReference,
  unionMembers,
  valueKind,
} from './python-module-scope.js';
import { typeOnOneLine } from './shared.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A parameter of the `__init__` that `dataclasses.dataclass` writes for a class. */
export interface PythonInitParam {
  name: string;
  type: string;
  /** Whether a caller can leave the parameter out: the field has a default
   *  value or a default factory. */
  hasDefault: boolean;
}

export interface PythonDataclassInit {
  /** The parameters, in order. */
  params: PythonInitParam[];
  external: PythonExternalNames;
}

// ---------------------------------------------------------------------------
// The annotation of a field
// ---------------------------------------------------------------------------

/** Each name and each dotted name in an expression, also in a quoted part of it. */
function referencesIn(reader: Reader, node: SyntaxNode, found: SyntaxNode[] = []): SyntaxNode[] {
  if (node.type === 'identifier') {
    found.push(node);
  } else if (node.type === 'attribute') {
    // A dotted name is one reference. Each other owner has its own names.
    const object = node.childForFieldName('object');
    if (object && isDottedName(object)) found.push(node);
    else if (object) referencesIn(reader, object, found);
  } else if (node.type === 'string') {
    const quoted = reader.syntax.quotedExpression(node);
    if (quoted) referencesIn(reader, quoted, found);
  } else {
    for (const child of node.namedChildren) referencesIn(reader, child, found);
  }
  return found;
}

/**
 * Returns the name that decides what a member of an annotation is: the name
 * itself for `Name`, and the name before the brackets for `Name[...]`.
 * Returns null for `None` and for a string, which have no such name, and
 * undefined for each other expression.
 */
function headOf(member: SyntaxNode): SyntaxNode | null | undefined {
  if (member.type === 'none' || member.type === 'string' || member.type === 'concatenated_string') return null;
  if (isDottedName(member)) return member;
  // `Name[...]` is a `generic_type` for a plain name and a `subscript` for a dotted name.
  let head: SyntaxNode | null = null;
  if (member.type === 'generic_type') head = member.namedChildren[0] ?? null;
  else if (member.type === 'subscript') head = member.childForFieldName('value');
  return head !== null && isDottedName(head) ? head : undefined;
}

/**
 * Returns what the annotation of a field makes of the field: a parameter of
 * `__init__`, or a class variable, which is none. Returns undefined when the
 * reader cannot tell. It adds to `external` (see `PythonExternalNames`).
 *
 * Python has two ways to read an annotation. It takes the object that the
 * annotation gives, and a field is a class variable when that object is
 * `ClassVar` or `ClassVar[...]`. With `from __future__ import annotations`,
 * and for a quoted annotation, it takes the text, and the first name of the
 * text decides. The reader answers when the two ways agree:
 *
 * - The annotation is `Name`, `Name[...]`, `None` or a union of these. Each
 *   other expression can give an object that the reader does not know.
 * - `ClassVar` or `ClassVar[...]`, under each name of that form and without
 *   quotes, is a class variable.
 * - The first name of each other annotation is one that the reader can
 *   follow. It is no special form, and it is no string: Python reads a
 *   string as the text of an annotation.
 * - `ClassVar` and `KW_ONLY` are in no other position. The fields after a
 *   `KW_ONLY` marker take their arguments by keyword, and they come after
 *   each other parameter. Python does not take `ClassVar` in a quoted
 *   annotation or in `Annotated[ClassVar[str], "doc"]` the same way in each
 *   case.
 */
function roleOfAnnotation(
  reader: Reader,
  annotation: SyntaxNode,
  shadowed: ReadonlySet<string>,
  external: ExternalNames,
): 'parameter' | 'class-variable' | undefined {
  let expression = reader.syntax.withoutParentheses(annotation);
  const quoted = expression.type === 'string' || expression.type === 'concatenated_string';
  if (quoted) {
    const inner = expression.type === 'string' ? reader.syntax.quotedExpression(expression) : undefined;
    if (inner === undefined) return undefined;
    expression = reader.syntax.withoutParentheses(inner);
  }

  const heads = unionMembers(reader, expression).map(headOf);
  if (heads.includes(undefined)) return undefined;
  const first = heads[0] ?? null;

  let role: 'parameter' | 'class-variable' = 'parameter';
  if (first !== null) {
    const resolved = resolveReference(reader, first, shadowed);
    switch (resolved?.kind) {
      case 'builtin':
      case 'object':
        break;
      case 'external':
        external.addType(resolved);
        break;
      case 'value':
        // A name of the module that an expression gives: `Json = Dict[str, Any]`.
        if (!isTypeValue(reader, resolved.node, external)) return undefined;
        break;
      case 'form':
        if (resolved.form === 'ClassVar' && heads.length === 1 && !quoted) role = 'class-variable';
        else if (resolved.form === 'ClassVar' || resolved.form === 'KW_ONLY') return undefined;
        break;
      default:
        return undefined;
    }
  }

  for (const reference of referencesIn(reader, expression)) {
    if (first !== null && reference.id === first.id) continue;
    const resolved = resolveReference(reader, reference, shadowed);
    // A type argument does not decide. A name of another module is still
    // one to look at: `Annotated[Var[str], "doc"]`.
    if (resolved?.kind === 'external') external.names.add(resolved.name);
    if (resolved?.kind === 'form' && (resolved.form === 'ClassVar' || resolved.form === 'KW_ONLY')) return undefined;
  }
  return role;
}

// ---------------------------------------------------------------------------
// The value of a field
// ---------------------------------------------------------------------------

/**
 * Reads a `field(...)` call: whether the field has a default. `default` and
 * `default_factory` give one, and `MISSING` is the value that says "none".
 * Returns undefined when the reader does not answer: an argument that is not
 * a keyword argument, `kw_only`, an `init` that is not the literal `True`,
 * and a default that is not a plain value for sure. `init=False` takes the
 * field out of `__init__`.
 */
function readFieldCall(
  reader: Reader,
  call: SyntaxNode,
  shadowed: ReadonlySet<string>,
  external: ExternalNames,
): 'default' | 'required' | undefined {
  let hasDefault = false;
  const seen = new Set<string>();
  for (const argument of call.childForFieldName('arguments')?.namedChildren ?? []) {
    if (argument.type === 'comment') continue;
    if (argument.type !== 'keyword_argument') return undefined;
    const name = argument.childForFieldName('name')?.text;
    const given = argument.childForFieldName('value');
    if (name === undefined || !given || seen.has(name)) return undefined;
    seen.add(name);
    const value = reader.syntax.withoutParentheses(given);
    if (name === 'kw_only' || (name === 'init' && value.type !== 'true')) return undefined;
    if (name !== 'default' && name !== 'default_factory') continue;
    const resolved = isDottedName(value) ? resolveReference(reader, value, shadowed) : undefined;
    if (resolved?.kind === 'form' && resolved.form === 'MISSING') continue;
    // Each other value is a default, but the reader must know that it is not `MISSING`.
    if (valueKind(reader, value, shadowed, external) === undefined) return undefined;
    hasDefault = true;
  }
  return hasDefault ? 'default' : 'required';
}

/**
 * Reads the value that the class body assigns to a field. No value is a
 * required parameter. `field(...)`, under each name of that function, says
 * whether the field has a default (`readFieldCall`). Each other value is the
 * default of the field, when it is a plain value for sure (`valueKind`).
 */
function readFieldValue(
  reader: Reader,
  value: SyntaxNode | null,
  shadowed: ReadonlySet<string>,
  external: ExternalNames,
): 'default' | 'required' | undefined {
  if (value === null) return 'required';
  const expression = reader.syntax.withoutParentheses(value);
  if (expression.type === 'call') {
    const callee = expression.childForFieldName('function');
    const resolved = callee ? resolveReference(reader, callee, shadowed) : undefined;
    if (resolved?.kind === 'form' && resolved.form === 'field') {
      return readFieldCall(reader, expression, shadowed, external);
    }
  }
  return valueKind(reader, expression, shadowed, external) === undefined ? undefined : 'default';
}

// ---------------------------------------------------------------------------
// The class
// ---------------------------------------------------------------------------

/** Returns true when the one decorator of a class is `dataclasses.dataclass` with the `__init__` it writes by default. */
function writesDefaultInit(reader: Reader, decorators: readonly SyntaxNode[]): boolean {
  // A second decorator can put another `__init__` on the class.
  if (decorators.length !== 1) return false;
  const expression = decorators[0].namedChildren.find((child) => child.type !== 'comment');
  if (!expression) return false;
  const decorator = reader.syntax.withoutParentheses(expression);
  const callee = decorator.type === 'call' ? decorator.childForFieldName('function') : decorator;
  const resolved = callee ? resolveReference(reader, callee, NO_NAMES) : undefined;
  if (resolved?.kind !== 'form' || resolved.form !== 'dataclass') return false;
  if (decorator.type !== 'call') return true;
  // `init=False` writes no `__init__`, and `kw_only=True` takes each argument by keyword.
  return (decorator.childForFieldName('arguments')?.namedChildren ?? []).every((argument) => {
    if (argument.type === 'comment') return true;
    const name = argument.type === 'keyword_argument' ? argument.childForFieldName('name')?.text : undefined;
    return name !== undefined && name !== 'init' && name !== 'kw_only';
  });
}

/** A field of a class body: `name: annotation` or `name: annotation = value`. */
interface FieldStatement {
  name: string;
  annotation: SyntaxNode;
  value: SyntaxNode | null;
}

/**
 * Reads the statements of a class body: its fields, in order, and each name
 * that the body binds. Returns undefined when the body has a statement that
 * can change the fields in a way the reader does not follow.
 *
 * A dataclass takes the default of a field from the attribute that the class
 * has under the name of the field. So a later `name = "x"` gives the field
 * `name` a default, and so does a method with that name. The reader does not
 * answer for a class that binds the name of a field in a second statement. A
 * field in an `if` block is a field too, and the reader does not read blocks.
 * A walrus binds a name of the class in the middle of a statement.
 */
function readClassBody(body: SyntaxNode): { fields: FieldStatement[]; bound: Set<string> } | undefined {
  const fields: FieldStatement[] = [];
  const fieldNames = new Set<string>();
  const bound = new Set<string>();
  const others = new Set<string>();

  for (const statement of body.namedChildren) {
    switch (statement.type) {
      case 'comment':
      case 'pass_statement':
        continue;
      case 'function_definition':
      case 'class_definition':
      case 'decorated_definition': {
        const definition =
          statement.type === 'decorated_definition' ? statement.childForFieldName('definition') : statement;
        const name = definition?.childForFieldName('name')?.text;
        // The class writes its own constructor, and the decorator keeps it.
        if (name === undefined || name === '__init__' || name === '__new__') return undefined;
        // The decorators, the default values and the bases run in the class body.
        if (statement.descendantsOfType('named_expression').some((walrus) => !isInInnerScope(walrus, statement))) {
          return undefined;
        }
        others.add(name);
        continue;
      }
      case 'expression_statement': {
        const children = statement.namedChildren.filter((child) => child.type !== 'comment');
        if (children.length !== 1) return undefined;
        const [expression] = children;
        // A docstring, also one of a field, and `...`.
        if (
          expression.type === 'string' ||
          expression.type === 'concatenated_string' ||
          expression.type === 'ellipsis'
        ) {
          continue;
        }
        if (expression.type !== 'assignment' || hasWalrus(expression)) return undefined;
        const left = expression.childForFieldName('left');
        const annotation = expression.childForFieldName('type');
        const value = expression.childForFieldName('right');
        if (!left || value?.type === 'assignment') return undefined;
        if (annotation) {
          if (left.type !== 'identifier' || fieldNames.has(left.text)) return undefined;
          fieldNames.add(left.text);
          fields.push({ name: left.text, annotation, value });
          if (value) bound.add(left.text);
        } else {
          if (left.type === 'identifier') others.add(left.text);
          for (const name of left.descendantsOfType('identifier')) others.add(name.text);
        }
        continue;
      }
      default:
        return undefined;
    }
  }

  for (const name of others) {
    if (fieldNames.has(name)) return undefined;
    bound.add(name);
  }
  return { fields, bound };
}

/**
 * Reads the `__init__` that `dataclasses.dataclass` writes for a class: its
 * fields, in declaration order. A caller can pass each one by position or by
 * keyword.
 *
 * Returns undefined for a class that is no such dataclass, and for each
 * class whose `__init__` the source does not give for sure:
 *
 * - The decorator is not `dataclasses.dataclass`, under each name of it, or
 *   it sets `init` or `kw_only`, or the class has a second decorator.
 * - The class statement has an argument. A base that is a dataclass gives
 *   the first parameters, and a metaclass can change the class.
 * - The module has a `from module import *`, which can bind each name.
 * - The class body has a statement that the reader does not follow
 *   (`readClassBody`), or a field that it cannot read (`roleOfAnnotation`,
 *   `readFieldValue`).
 *
 * A class variable (`ClassVar`) is no parameter, and it is not in the list.
 * An `InitVar` is a parameter.
 */
export function readDataclassInit(
  decorators: readonly SyntaxNode[],
  classNode: SyntaxNode,
  scope: ModuleScope,
  syntax: AnnotationSyntax,
): PythonDataclassInit | undefined {
  const reader: Reader = { scope, syntax, before: classNode.startIndex };
  if (scope.starModules.length > 0 || !writesDefaultInit(reader, decorators)) return undefined;
  if (classNode.childForFieldName('superclasses')?.namedChildren.some((child) => child.type !== 'comment')) {
    return undefined;
  }
  const body = classNode.childForFieldName('body');
  const statements = body ? readClassBody(body) : undefined;
  if (statements === undefined) return undefined;

  const external = new ExternalNames();
  const params: PythonInitParam[] = [];
  for (const field of statements.fields) {
    const role = roleOfAnnotation(reader, field.annotation, statements.bound, external);
    if (role === undefined) return undefined;
    if (role === 'class-variable') continue;
    const value = readFieldValue(reader, field.value, statements.bound, external);
    if (value === undefined) return undefined;
    params.push({ name: field.name, type: typeOnOneLine(field.annotation.text), hasDefault: value === 'default' });
  }
  return { params, external: external.toRecord() };
}
