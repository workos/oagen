/**
 * Reads what the names of a Python module stand for.
 *
 * Python decides by the objects that the names of a module stand for, not by
 * their spelling. `CV[str]` is a class variable after
 * `from typing import ClassVar as CV`, and `f()` is a field without a default
 * after `from dataclasses import field as f`. So a reader that must be exact
 * resolves each name through the statements of the module (`moduleScopeOf`,
 * `resolveReference`), and it reads a value only when it knows what the
 * value is (`valueKind`).
 *
 * The reader works from the things that it knows for sure. Each other thing
 * gives no answer: a name with two bindings, a name that a block binds, the
 * attribute of an object, a call of a function of the SDK. It reads the
 * bindings from the statements of the module. It does not follow code that
 * binds a name in another way (`globals()`, `setattr` on a module, `exec`).
 */
import type { SyntaxNode, Tree } from 'tree-sitter';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The two readers of an annotation that the parser of the module has. */
export interface AnnotationSyntax {
  /** The node without parentheses and without the `type` node around an annotation. */
  withoutParentheses(node: SyntaxNode): SyntaxNode;
  /** The expression in a quoted annotation, or undefined when the string is not one expression. */
  quotedExpression(node: SyntaxNode): SyntaxNode | undefined;
}

/**
 * The names of other modules that a reading takes for ordinary names: a
 * class, a function or a plain value, and no special form. The reading
 * stands only when `PythonSdkNames.areOrdinary` says that they are.
 */
export interface PythonExternalNames {
  /** Each name, as the other module declares it: `from .models import Owner as O` gives `Owner`. */
  names: string[];
  /** The modules that give a name which decides the reading, as the import
   *  statement has them: `.models`, `acme.models`, `datetime`. */
  modules: string[];
  /** The names, of `names`, that an annotation has as its first name. Such a
   *  name must stand for a type: Python reads a string as the text of an
   *  annotation. */
  types: string[];
}

// ---------------------------------------------------------------------------
// What the reader knows
// ---------------------------------------------------------------------------

/**
 * The special forms that change the `__init__` of a dataclass, by the module
 * that declares them. `InitVar` is not here: a field of that type is a
 * parameter, as each other field is.
 */
const SPECIAL_FORMS: Readonly<Record<string, ReadonlySet<string>>> = {
  typing: new Set(['ClassVar']),
  dataclasses: new Set(['Field', 'KW_ONLY', 'MISSING', 'dataclass', 'field']),
};

export const SPECIAL_FORM_NAMES: readonly string[] = Object.values(SPECIAL_FORMS).flatMap((names) => [...names]);

/** The functions of `typing` that make a type. A call of one gives an object that is no special form. */
const TYPE_FACTORIES: ReadonlySet<string> = new Set(['NewType', 'ParamSpec', 'TypeVar', 'TypeVarTuple']);

/** The builtin types. A call of one gives an instance of that type, which is a plain value. */
const BUILTIN_TYPES: ReadonlySet<string> = new Set([
  'bool',
  'bytearray',
  'bytes',
  'complex',
  'dict',
  'float',
  'frozenset',
  'int',
  'list',
  'object',
  'range',
  'set',
  'str',
  'tuple',
]);

/** `typing_extensions` gives the forms of `typing` under the same names. */
function declaringModule(module: string): string {
  return module === 'typing_extensions' ? 'typing' : module;
}

/** Whether the module is `typing` or `dataclasses`: the reader knows each name of it. */
export function declaresSpecialForms(module: string): boolean {
  return Object.hasOwn(SPECIAL_FORMS, declaringModule(module));
}

// ---------------------------------------------------------------------------
// The names of a module
// ---------------------------------------------------------------------------

/** What a statement binds a name of a module to. */
type Bound =
  /** `import typing as t`: the name is a module. */
  | { kind: 'module'; module: string }
  /** `from typing import ClassVar as CV`: the name is a name of another module. */
  | { kind: 'imported'; module: string; name: string }
  /** A class or a function of the module, with the decorators of the statement. */
  | { kind: 'definition'; decorators: SyntaxNode[] }
  /** `CV = ClassVar`: the name is what the expression gives. */
  | { kind: 'alias'; value: SyntaxNode };

/** Where the statement is: Python reads a class with the names that it has at that moment. */
interface Place {
  start: number;
  /** The statement is in a block (`if`, `try`, `for`, `with`), so it can stay without effect. */
  conditional: boolean;
}

/**
 * The binding of a name. `unknown` is a name that two statements bind to two
 * things, or that a statement binds in a way the reader does not follow (a
 * loop, a `with`, a tuple, a walrus, a `global` in a function).
 */
type Binding = (Bound & Place) | { kind: 'unknown' };

export interface ModuleScope {
  bindings: Map<string, Binding>;
  /** The dotted paths that an `import a.b` statement loads, each with the
   *  start of the first such statement: `a` and `a.b`. */
  loadedModules: Map<string, number>;
  /** The modules of each `from module import *`. */
  starModules: string[];
  /** The module has a `__getattr__` function that can give each name (see `lazyImportsOf`). */
  hasOpenGetattr: boolean;
}

function sameBound(a: Bound, b: Bound): boolean {
  if (a.kind === 'imported' && b.kind === 'imported') {
    return declaringModule(a.module) === declaringModule(b.module) && a.name === b.name;
  }
  if (a.kind === 'module' && b.kind === 'module') return declaringModule(a.module) === declaringModule(b.module);
  return false;
}

/**
 * Whether a node is in the body of a function, of a lambda or of a class: a
 * name that it binds is no name of the scope around. The search goes up to
 * `outer`, or to the root of the tree.
 */
export function isInInnerScope(node: SyntaxNode, outer?: SyntaxNode): boolean {
  for (let child = node, parent = node.parent; parent !== null; child = parent, parent = parent.parent) {
    const hasScope =
      parent.type === 'function_definition' || parent.type === 'lambda' || parent.type === 'class_definition';
    if (hasScope && parent.childForFieldName('body')?.id === child.id) return true;
    if (parent.id === outer?.id) return false;
  }
  return false;
}

/** The text of a string literal with no prefix, no escape and no interpolation. */
function plainStringOf(node: SyntaxNode): string | undefined {
  if (node.type !== 'string' || node.namedChildCount !== 3) return undefined;
  const [start, content, end] = node.namedChildren;
  const isPlain =
    (start.text === '"' || start.text === "'") &&
    content.type === 'string_content' &&
    content.namedChildCount === 0 &&
    end.type === 'string_end';
  return isPlain ? content.text : undefined;
}

/** A name that a `__getattr__` function of a module gives: the name `imported` of `module`. */
interface LazyImport {
  name: string;
  module: string;
  imported: string;
}

/**
 * Reads a `__getattr__` function of a module that gives each name from an
 * import. A module has such a function to load another module late:
 *
 *     def __getattr__(name):
 *         if name == "Alias":
 *             from .models import Model
 *
 *             return Model
 *         raise AttributeError(name)
 *
 * Returns the names, or undefined for a function of another shape. That
 * function can give each name, and it can give it a special form.
 */
function lazyImportsOf(definition: SyntaxNode): LazyImport[] | undefined {
  const parameters = definition.childForFieldName('parameters')?.namedChildren ?? [];
  const parameter = parameters[0]?.type === 'typed_parameter' ? parameters[0].namedChildren[0] : parameters[0];
  if (parameters.length !== 1 || parameter?.type !== 'identifier') return undefined;

  const lazy: LazyImport[] = [];
  for (const statement of definition.childForFieldName('body')?.namedChildren ?? []) {
    if (statement.type === 'comment' || statement.type === 'raise_statement') continue;
    // A docstring.
    if (statement.type === 'expression_statement' && statement.namedChildren[0]?.type === 'string') continue;
    if (statement.type !== 'if_statement' || statement.childrenForFieldName('alternative').length > 0) {
      return undefined;
    }
    // `name == "Alias"`
    const condition = statement.childForFieldName('condition');
    const compared = condition?.type === 'comparison_operator' ? condition.namedChildren : [];
    const isEquality =
      condition?.children
        .filter((child) => !child.isNamed)
        .map((child) => child.type)
        .join() === '==';
    const name = compared.length === 2 && compared[0].text === parameter.text ? plainStringOf(compared[1]) : undefined;
    if (!isEquality || compared[0]?.type !== 'identifier' || name === undefined) return undefined;

    // `from module import Name`, then `return Name`.
    const imports = new Map<string, { module: string; imported: string }>();
    let returned: string | undefined;
    for (const inner of statement.childForFieldName('consequence')?.namedChildren ?? []) {
      if (inner.type === 'comment') continue;
      if (returned !== undefined) return undefined;
      if (inner.type === 'import_from_statement') {
        const module = inner.childForFieldName('module_name')?.text.replace(/\s+/g, '');
        if (module === undefined || inner.namedChildren.some((child) => child.type === 'wildcard_import')) {
          return undefined;
        }
        for (const item of inner.childrenForFieldName('name')) {
          const imported = item.type === 'aliased_import' ? item.childForFieldName('name') : item;
          const local = item.type === 'aliased_import' ? item.childForFieldName('alias') : item;
          if (!imported || !local || imports.has(local.text)) return undefined;
          imports.set(local.text, { module, imported: imported.text });
        }
      } else if (inner.type === 'return_statement' && inner.namedChildren[0]?.type === 'identifier') {
        returned = inner.namedChildren[0].text;
      } else {
        return undefined;
      }
    }
    const source = returned === undefined ? undefined : imports.get(returned);
    if (source === undefined) return undefined;
    lazy.push({ name, ...source });
  }
  return lazy;
}

/**
 * Reads the bindings of the names of a module: each statement outside a
 * function and outside a class. A second binding of a name makes it
 * `unknown`, but two imports of one name from `typing` and from
 * `typing_extensions` are one binding.
 */
export function moduleScopeOf(tree: Tree): ModuleScope {
  const bindings = new Map<string, Binding>();
  const loadedModules = new Map<string, number>();
  const starModules: string[] = [];
  let hasOpenGetattr = false;

  const bind = (name: string, binding: Bound & Place): void => {
    const previous = bindings.get(name);
    if (previous === undefined) bindings.set(name, binding);
    else if (previous.kind === 'unknown' || !sameBound(previous, binding)) bindings.set(name, { kind: 'unknown' });
    // Two statements bind the name to one thing. The one that runs for sure decides.
    else if (previous.conditional && !binding.conditional) bindings.set(name, binding);
  };
  const forget = (name: string): void => {
    bindings.set(name, { kind: 'unknown' });
  };
  const forgetEachName = (target: SyntaxNode): void => {
    if (target.type === 'identifier') forget(target.text);
    for (const name of target.descendantsOfType('identifier')) forget(name.text);
  };

  const visit = (parent: SyntaxNode, conditional: boolean): void => {
    for (const node of parent.namedChildren) {
      const place: Place = { start: node.startIndex, conditional };
      switch (node.type) {
        case 'import_statement':
          for (const imported of node.childrenForFieldName('name')) {
            if (imported.type === 'aliased_import') {
              const module = imported.childForFieldName('name');
              const alias = imported.childForFieldName('alias');
              if (module && alias) bind(alias.text, { kind: 'module', module: module.text, ...place });
              continue;
            }
            // `import os.path` binds `os`, and it loads `os` and `os.path`.
            const segments = imported.namedChildren.map((segment) => segment.text);
            if (segments.length === 0) continue;
            bind(segments[0], { kind: 'module', module: segments[0], ...place });
            for (let end = 1; end <= segments.length && !conditional; end++) {
              const path = segments.slice(0, end).join('.');
              if (!loadedModules.has(path)) loadedModules.set(path, node.startIndex);
            }
          }
          break;
        case 'import_from_statement': {
          const module = node.childForFieldName('module_name')?.text.replace(/\s+/g, '');
          if (module === undefined) break;
          if (node.namedChildren.some((child) => child.type === 'wildcard_import')) starModules.push(module);
          for (const imported of node.childrenForFieldName('name')) {
            const name = imported.type === 'aliased_import' ? imported.childForFieldName('name') : imported;
            const local = imported.type === 'aliased_import' ? imported.childForFieldName('alias') : imported;
            if (name && local) bind(local.text, { kind: 'imported', module, name: name.text, ...place });
          }
          break;
        }
        case 'function_definition':
        case 'class_definition':
        case 'decorated_definition': {
          const definition = node.type === 'decorated_definition' ? node.childForFieldName('definition') : node;
          const name = definition?.childForFieldName('name');
          if (!definition || !name) break;
          if (name.text === '__getattr__') {
            // Python calls the function for a name that the module does not
            // have. So such a name is one that another module can import,
            // and it is no name for the statements of this module.
            const lazy = node.type === 'function_definition' ? lazyImportsOf(definition) : undefined;
            if (lazy === undefined) hasOpenGetattr = true;
            for (const { name: given, module, imported } of lazy ?? []) {
              bind(given, { kind: 'imported', module, name: imported, start: node.startIndex, conditional: true });
            }
          }
          const decorators = node.namedChildren.filter((child) => child.type === 'decorator');
          bind(name.text, { kind: 'definition', decorators, ...place });
          break;
        }
        case 'assignment': {
          const left = node.childForFieldName('left');
          const right = node.childForFieldName('right');
          // `name: Type` with no value binds no name.
          if (!left || !right) break;
          if (left.type === 'identifier' && right.type !== 'assignment') {
            bind(left.text, { kind: 'alias', value: right, ...place });
          } else {
            forgetEachName(left);
            if (right.type === 'assignment') visit(node, conditional);
          }
          break;
        }
        case 'augmented_assignment':
        case 'for_statement': {
          const left = node.childForFieldName('left');
          if (left) forgetEachName(left);
          if (node.type === 'for_statement') visit(node, conditional);
          break;
        }
        case 'as_pattern_target':
        case 'delete_statement':
          forgetEachName(node);
          break;
        case 'type_alias_statement': {
          const name = node.namedChildren[0];
          if (name) forgetEachName(name);
          break;
        }
        case 'match_statement':
          // A pattern binds each name in it that is no dotted name.
          for (const pattern of node.descendantsOfType('case_pattern')) {
            for (const name of pattern.descendantsOfType('identifier')) {
              const inDottedName = name.parent?.type === 'dotted_name' && name.parent.namedChildCount > 1;
              if (!inDottedName) forget(name.text);
            }
          }
          visit(node, conditional);
          break;
        default:
          visit(node, conditional || node.type === 'block');
      }
    }
  };
  visit(tree.rootNode, false);

  // A walrus binds a name in the scope that it stands in, and a function
  // binds a name of the module after `global`.
  for (const walrus of tree.rootNode.descendantsOfType('named_expression')) {
    const name = walrus.childForFieldName('name');
    if (name && !isInInnerScope(walrus)) forget(name.text);
  }
  for (const statement of tree.rootNode.descendantsOfType('global_statement')) forgetEachName(statement);

  // `__getattr__` as the name of each other thing is a function that the reader did not read.
  if (bindings.has('__getattr__') && bindings.get('__getattr__')?.kind !== 'definition') hasOpenGetattr = true;
  return { bindings, loadedModules, starModules, hasOpenGetattr };
}

// ---------------------------------------------------------------------------
// What a name stands for
// ---------------------------------------------------------------------------

/** What an expression that is a name stands for. */
export type Resolved =
  /** A special form: a name of `SPECIAL_FORMS`. */
  | { kind: 'form'; form: string }
  | { kind: 'module'; module: string }
  /** A name that no statement of the module binds. */
  | { kind: 'builtin'; name: string }
  /** A class or a function of the module, or a name of `typing` or of
   *  `dataclasses` that is no special form (`typingName`, for `typing`). */
  | { kind: 'object'; typingName?: string }
  /** A name of a module that the reader does not read, under the name it has there. */
  | { kind: 'external'; name: string; module: string }
  /** An expression that is not a name. */
  | { kind: 'value'; node: SyntaxNode };

export const NO_NAMES: ReadonlySet<string> = new Set();

/** The name `name` of the module `module`. */
function memberOf(module: string, name: string): Resolved {
  const declaring = declaringModule(module);
  if (!Object.hasOwn(SPECIAL_FORMS, declaring)) return { kind: 'external', name, module };
  if (SPECIAL_FORMS[declaring].has(name)) return { kind: 'form', form: name };
  return declaring === 'typing' ? { kind: 'object', typingName: name } : { kind: 'object' };
}

export interface Reader {
  scope: ModuleScope;
  syntax: AnnotationSyntax;
  /** The start of the class statement. Python reads the class with the
   *  names that the statements before it bind. */
  before: number;
}

/** Whether the result can be a special form, or a module that has one. */
function canBeSpecialForm(resolved: Resolved | undefined): boolean {
  if (resolved === undefined || resolved.kind === 'form') return true;
  return resolved.kind === 'module' && declaresSpecialForms(resolved.module);
}

export function isDottedName(node: SyntaxNode): boolean {
  if (node.type === 'identifier') return true;
  if (node.type !== 'attribute') return false;
  const object = node.childForFieldName('object');
  return object !== null && isDottedName(object);
}

/**
 * Returns what a name of the module stands for, or undefined when the reader
 * cannot tell. `followed` holds the aliases on the way, so that two aliases
 * of each other end the search.
 *
 * A statement in a block can stay without effect: `if TYPE_CHECKING:` does
 * not run its imports. A statement after the class has no effect when Python
 * reads the class. Such a binding gives no answer when it is one to a
 * special form. For each other name the answer is the same with the binding
 * and without it: the name is no special form.
 */
export function resolveName(reader: Reader, name: string, followed: Set<string> = new Set()): Resolved | undefined {
  const binding = reader.scope.bindings.get(name);
  // Python gives a module names such as `__doc__`, which no statement binds.
  if (binding === undefined) return name.startsWith('__') ? undefined : { kind: 'builtin', name };
  if (binding.kind === 'unknown') return undefined;
  const resolved = resolveBound(reader, name, binding, followed);
  const runsBeforeTheClass = !binding.conditional && binding.start < reader.before;
  return runsBeforeTheClass || !canBeSpecialForm(resolved) ? resolved : undefined;
}

function resolveBound(reader: Reader, name: string, bound: Bound, followed: Set<string>): Resolved | undefined {
  switch (bound.kind) {
    case 'module':
      return { kind: 'module', module: bound.module };
    case 'imported':
      return memberOf(bound.module, bound.name);
    case 'definition': {
      // A decorator can give the name each other object. The reader knows
      // `dataclasses.dataclass` and the decorators of `typing`, which give
      // the class or the function back.
      if (followed.has(name)) return undefined;
      followed.add(name);
      const givesTheDefinitionBack = bound.decorators.every((decorator) => {
        const expression = decorator.namedChildren.find((child) => child.type !== 'comment');
        const applied = expression ? reader.syntax.withoutParentheses(expression) : undefined;
        const callee = applied?.type === 'call' ? applied.childForFieldName('function') : applied;
        const resolved = callee ? resolveReference(reader, callee, NO_NAMES, followed) : undefined;
        if (resolved?.kind === 'form') return resolved.form === 'dataclass';
        return resolved?.kind === 'object' && resolved.typingName !== undefined;
      });
      return givesTheDefinitionBack ? { kind: 'object' } : undefined;
    }
    case 'alias': {
      if (followed.has(name)) return undefined;
      followed.add(name);
      const value = reader.syntax.withoutParentheses(bound.value);
      if (isDottedName(value)) return resolveReference(reader, value, NO_NAMES, followed);
      // `Kind = ClassVar[str]` stands for the form as `ClassVar` does.
      if (value.type === 'subscript') {
        const head = value.childForFieldName('value');
        const resolved = head && isDottedName(head) ? resolveReference(reader, head, NO_NAMES, followed) : undefined;
        if (resolved?.kind === 'form' && resolved.form === 'ClassVar') return resolved;
      }
      return { kind: 'value', node: value };
    }
  }
}

/**
 * Returns what an expression stands for: a name, or a dotted name. Returns
 * undefined when the reader cannot tell. A name in `shadowed` is one that the
 * class body binds: Python reads it from the class in one case and from the
 * module in another, so the reader does not answer for it.
 *
 * The reader follows a dot only from a module to one of its names. The
 * attribute of each other object is a name that it cannot follow: a class
 * can have `CV = ClassVar` in its body.
 */
export function resolveReference(
  reader: Reader,
  node: SyntaxNode,
  shadowed: ReadonlySet<string>,
  followed: Set<string> = new Set(),
): Resolved | undefined {
  const expression = reader.syntax.withoutParentheses(node);
  if (expression.type === 'identifier') {
    return shadowed.has(expression.text) ? undefined : resolveName(reader, expression.text, followed);
  }
  if (expression.type === 'attribute') {
    const object = expression.childForFieldName('object');
    const attribute = expression.childForFieldName('attribute');
    if (!object || !attribute) return undefined;
    const owner = resolveReference(reader, object, shadowed, followed);
    if (owner?.kind !== 'module') return undefined;
    // `import os.path` makes `os.path` a module.
    const path = `${owner.module}.${attribute.text}`;
    const loaded = reader.scope.loadedModules.get(path);
    if (loaded !== undefined && loaded < reader.before) return { kind: 'module', module: path };
    return memberOf(owner.module, attribute.text);
  }
  return { kind: 'value', node: expression };
}

/** Collects the names of other modules that a reading depends on. */
export class ExternalNames {
  readonly names = new Set<string>();
  readonly modules = new Set<string>();
  readonly types = new Set<string>();

  /** A name that decides the reading: the reader must know its module. */
  add(resolved: { name: string; module: string }): void {
    this.names.add(resolved.name);
    this.modules.add(resolved.module);
  }

  /** The first name of an annotation: it decides the reading, and it must stand for a type. */
  addType(resolved: { name: string; module: string }): void {
    this.add(resolved);
    this.types.add(resolved.name);
  }

  get isEmpty(): boolean {
    return this.names.size === 0 && this.modules.size === 0;
  }

  toRecord(): PythonExternalNames {
    return { names: [...this.names].sort(), modules: [...this.modules].sort(), types: [...this.types].sort() };
  }
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** `data` is a value that literals make. `object` is a class, a function or a type. */
export type ValueKind = 'data' | 'object';

export function hasWalrus(node: SyntaxNode): boolean {
  return node.type === 'named_expression' || node.descendantsOfType('named_expression').length > 0;
}

/**
 * Returns the kind of a value that is plain for sure: no `dataclasses.Field`,
 * not `MISSING`, and no object of a class of the SDK. Returns undefined for
 * each other expression.
 *
 * A dataclass takes a plain value in the class body for the default of the
 * field. It reads a `Field` for its arguments, `MISSING` as "no default",
 * and an object with a `__get__` method through that method. So the reader
 * answers only for:
 *
 * - a literal, and a list, tuple, set or dictionary of plain values;
 * - an operator or a conditional expression on plain values, and a type
 *   with arguments (`Dict[str, Any]`);
 * - a name that stands for a class, for a function or for one of these
 *   values, and a name of another module (`external`);
 * - a call of a builtin type (`tuple()`, `frozenset(...)`) or of a function
 *   of `typing` that makes a type (`TypeVar`), and a lambda.
 *
 * Each other call gives no answer: a function of the SDK can return
 * `field(...)`. So does the attribute of an object: `Status.ACTIVE`.
 */
export function valueKind(
  reader: Reader,
  node: SyntaxNode,
  shadowed: ReadonlySet<string>,
  external: ExternalNames,
  depth = 0,
): ValueKind | undefined {
  const expression = reader.syntax.withoutParentheses(node);
  const kindOf = (child: SyntaxNode): ValueKind | undefined => valueKind(reader, child, shadowed, external, depth);
  /** `data` when each part is, `object` when each part is plain, and undefined when one is not. */
  const kindOfEach = (parts: readonly SyntaxNode[]): ValueKind | undefined => {
    let kind: ValueKind = 'data';
    for (const part of parts) {
      if (part.type === 'comment') continue;
      const partKind = kindOf(part);
      if (partKind === undefined) return undefined;
      if (partKind === 'object') kind = 'object';
    }
    return kind;
  };

  if (isDottedName(expression)) {
    const resolved = resolveReference(reader, expression, shadowed);
    switch (resolved?.kind) {
      case 'builtin':
      case 'object':
        return 'object';
      case 'external':
        external.add(resolved);
        return 'object';
      case 'value':
        // A name of the module that an expression gives: read that
        // expression. An alias of an alias reads one more statement.
        return depth < 8 ? valueKind(reader, resolved.node, NO_NAMES, external, depth + 1) : undefined;
      default:
        return undefined;
    }
  }

  switch (expression.type) {
    case 'integer':
    case 'float':
    case 'true':
    case 'false':
    case 'none':
    case 'ellipsis':
      return 'data';
    case 'string': {
      // An f-string runs each expression in it.
      const interpolated = expression
        .descendantsOfType('interpolation')
        .map((interpolation) => interpolation.childForFieldName('expression'));
      return interpolated.every((part) => part !== null && kindOf(part) !== undefined) ? 'data' : undefined;
    }
    case 'concatenated_string':
    case 'list':
    case 'tuple':
    case 'set':
    case 'dictionary':
    case 'expression_list':
      return kindOfEach(expression.namedChildren) === undefined ? undefined : 'data';
    case 'pair':
    case 'list_splat':
    case 'dictionary_splat':
    case 'slice':
    case 'unary_operator':
    case 'not_operator':
    case 'binary_operator':
    case 'boolean_operator':
    case 'comparison_operator':
    case 'conditional_expression':
      return kindOfEach(expression.namedChildren);
    case 'subscript': {
      // `Dict[str, Any]`: a type with arguments. An item of a list or of a
      // dictionary is no such value: a call can put each object in one.
      const head = expression.childForFieldName('value');
      const resolved = head && isDottedName(head) ? resolveReference(reader, head, shadowed) : undefined;
      if (resolved?.kind !== 'builtin' && resolved?.kind !== 'object') return undefined;
      return kindOfEach(expression.childrenForFieldName('subscript')) === undefined ? undefined : 'object';
    }
    case 'keyword_argument': {
      const value = expression.childForFieldName('value');
      return value ? kindOf(value) : undefined;
    }
    case 'call': {
      const callee = expression.childForFieldName('function');
      const given = expression.childForFieldName('arguments');
      const resolved = callee && isDottedName(callee) ? resolveReference(reader, callee, shadowed) : undefined;
      const makesBuiltin = resolved?.kind === 'builtin' && BUILTIN_TYPES.has(resolved.name);
      const makesType =
        resolved?.kind === 'object' && resolved.typingName !== undefined && TYPE_FACTORIES.has(resolved.typingName);
      if ((!makesBuiltin && !makesType) || given?.type !== 'argument_list') return undefined;
      if (kindOfEach(given.namedChildren) === undefined) return undefined;
      return makesBuiltin ? 'data' : 'object';
    }
    case 'lambda':
      return hasWalrus(expression) ? undefined : 'object';
    default:
      return undefined;
  }
}

/** The members of `A | B | C`, each without parentheses. Each other expression is its one member. */
export function unionMembers(reader: Reader, node: SyntaxNode): SyntaxNode[] {
  const expression = reader.syntax.withoutParentheses(node);
  // The grammar has a `union_type` for some unions, and a `binary_operator` for the others.
  const isUnion =
    expression.type === 'union_type' ||
    (expression.type === 'binary_operator' && expression.childForFieldName('operator')?.text === '|');
  if (!isUnion) return [expression];
  return expression.namedChildren
    .filter((child) => child.type !== 'comment')
    .flatMap((member) => unionMembers(reader, member));
}

/**
 * Returns whether a value of the module is a type for sure: `Dict[str, Any]`,
 * `NewType("Id", str)`, `Owner | None`. A string is no type. Python reads a
 * string in the position of an annotation as the text of an annotation, so
 * `Kind = "ClassVar[str]"` makes a field of the type `Kind` a class variable.
 */
export function isTypeValue(reader: Reader, node: SyntaxNode, external: ExternalNames): boolean {
  return unionMembers(reader, node).every((member) => {
    if (member.type === 'none') return true;
    const isTypeExpression = member.type === 'subscript' || member.type === 'call' || isDottedName(member);
    return isTypeExpression && valueKind(reader, member, NO_NAMES, external) === 'object';
  });
}
