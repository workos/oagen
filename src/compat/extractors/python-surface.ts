/**
 * Python surface builder — transforms parsed Python symbols into an ApiSurface.
 *
 * Mapping:
 *   class Foo(TypedDict)              → ApiInterface (keys, optional per PEP 589 and PEP 655)
 *   class Foo(BaseModel/custom model)  → ApiInterface (fields from annotations)
 *   class Foo(Protocol)               → ApiClass (canonical service)
 *   Sync/Async impl classes           → skip (Protocol takes precedence)
 *   FooType = Literal[...]            → ApiEnum (members = literal strings)
 *   FooResource = ListResource[...]    → ApiTypeAlias
 *   Exception subclass                → ApiClass
 *   Other class with methods          → ApiClass
 */

import type {
  ApiClass,
  ApiMethod,
  ApiParam,
  ApiInterface,
  ApiField,
  ApiTypeAlias,
  ApiEnum,
  LanguageHints,
} from '../types.js';
import type { PythonClass, ParsedPythonFile } from './python-parser.js';
import { sortRecord, ExportCollector, overloadsOf, ConstructorParamsByName } from './shared.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Default model base classes. Overridden by hints.modelBaseClasses when provided. */
const DEFAULT_MODEL_BASES: string[] = [];

/** Known dict-like base classes (→ ApiInterface). */
const DICT_BASES = new Set(['TypedDict']);

/** The base that gives type parameters to a generic class. It has no keys. */
const GENERIC_BASE = 'Generic';

/** Known protocol bases (→ ApiClass as service). */
const PROTOCOL_BASES = new Set(['Protocol']);

/** Default exception bases. Overridden by hints.exceptionBaseClasses when provided. */
const DEFAULT_EXCEPTION_BASES = ['Exception', 'BaseException'];

/** Check if a class has any of the given base classes (by simple name). */
function hasBase(cls: PythonClass, bases: Set<string>): boolean {
  return cls.bases.some((b) => bases.has(b));
}

/**
 * True when the class carries a `@dataclass` decorator (with or without
 * arguments — `@dataclass`, `@dataclass()`, `@dataclass(slots=True)`, etc.).
 *
 * Dataclasses are the canonical "data-shape" Python construct: their
 * structural identity is the field set, even when generated alongside
 * helper methods like `from_dict` / `to_dict`. Without this signal the
 * extractor categorizes them as plain method-bearing classes (category 5)
 * and loses the field info — which then prevents the compat differ from
 * recognizing renames structurally.
 */
function isDataclass(cls: PythonClass): boolean {
  return cls.decorators.some((d) => /^dataclass(\s*\(.*\))?$/.test(d));
}

/** `init=` or `kw_only=` as a keyword argument, or a `**` argument that can hold one. */
const SETS_INIT_OR_KW_ONLY = /\b(?:init|kw_only)\s*=|\*\*/;

/**
 * The parameters of the `__init__` that `@dataclass` writes for a class, in
 * order: its fields, in declaration order. A caller can pass each one by
 * position or by keyword. `optional` is true for a field with a value in the
 * class body.
 *
 * There is no result when the class body does not give that list:
 *
 * - The class has a base. A base that is a dataclass gives the first
 *   parameters, and they are not in the body of this class.
 * - The class writes its own `__init__`. The decorator keeps it.
 * - The decorator sets `init` or `kw_only`, or a field does with `field(...)`
 *   or with a `KW_ONLY` marker. Such a field is not a parameter, or it comes
 *   after each parameter that a caller can pass by position.
 *
 * A `ClassVar` is not a field of the dataclass, and it is not in the list. An
 * `InitVar` is a parameter, and it is.
 */
function dataclassConstructor(cls: PythonClass): ApiParam[] | undefined {
  if (cls.bases.length > 0 || cls.baseNames.length > 0) return undefined;
  if (cls.methods.some((method) => method.name === '__init__')) return undefined;
  if (cls.decorators.some((decorator) => /^dataclass\b/.test(decorator) && SETS_INIT_OR_KW_ONLY.test(decorator))) {
    return undefined;
  }
  const params: ApiParam[] = [];
  for (const field of cls.fields) {
    const annotation = field.type.replace(/^['"]/, '');
    if (/^(?:\w+\.)*ClassVar\b/.test(annotation)) continue;
    if (/\bKW_ONLY\b/.test(annotation)) return undefined;
    // Only the names the class body gives: `toString` is a name of every object.
    const value =
      cls.fieldDefaults && Object.hasOwn(cls.fieldDefaults, field.name) ? cls.fieldDefaults[field.name] : undefined;
    if (value !== undefined && SETS_INIT_OR_KW_ONLY.test(value)) return undefined;
    params.push({
      name: field.name,
      type: field.type,
      optional: field.hasDefault,
      passingStyle: 'keyword_or_positional',
    });
  }
  return params;
}

/** Check if a class is a model class (inherits from BaseModel or configured model bases,
 *  transitively from another class that does). */
function isModelClass(cls: PythonClass, allClasses: Map<string, PythonClass>, modelBases: Set<string>): boolean {
  if (hasBase(cls, modelBases)) return true;
  // Check transitively: if parent class is a model
  for (const base of cls.bases) {
    const parentCls = allClasses.get(base);
    if (parentCls && isModelClass(parentCls, allClasses, modelBases)) return true;
  }
  return false;
}

/**
 * Returns `true` when a class is a root `TypedDict`: one of its bases is
 * `TypedDict`, and each other base is `Generic[...]`. Thus the class body
 * declares all keys of the class.
 *
 * The function compares the declaration name of each base
 * (`PythonClass.baseNames`). Thus the spelling of the base makes no
 * difference: `TypedDict`, `typing.TypedDict`, `typing_extensions.TypedDict`,
 * an alias (`TypedDict as TD`).
 *
 * `Generic` is the base of `typing` only when no class of the SDK has that
 * name. A class of the SDK with the name `Generic` can be a `TypedDict` with
 * keys, and the source does not tell which of the two a base is. A class
 * with such a base is thus not a root class, and it keeps the unknown mark.
 */
function isRootTypedDict(cls: PythonClass, allClasses: Map<string, PythonClass>): boolean {
  const isTypedDictBase = (name: string | undefined): boolean => name !== undefined && DICT_BASES.has(name);
  const isGenericBase = (name: string | undefined): boolean => name === GENERIC_BASE && !allClasses.has(GENERIC_BASE);
  return (
    cls.baseNames.some(isTypedDictBase) && cls.baseNames.every((name) => isTypedDictBase(name) || isGenericBase(name))
  );
}

/**
 * Builds the surface record of a root `TypedDict` class: each key with its
 * optionality.
 *
 * PEP 589 and PEP 655 give the rule. A key in `NotRequired[...]` is optional.
 * A key in `Required[...]` is required (`PythonField.required`). Each other
 * key is optional when the class statement has `total=False`, and required
 * if not. A key has no default. A default value in the source does not make
 * a key optional.
 *
 * In one case the source does not tell which keys are optional: `total` is
 * not a literal (`total=FLAG`, `**options`). Only then does the record have
 * the unknown mark (`ApiInterface.fieldOptionalityUnknown`).
 */
function typedDictInterface(cls: PythonClass): ApiInterface {
  const total = cls.total ?? true;
  const fields: Record<string, ApiField> = {};
  for (const field of cls.fields) {
    fields[field.name] = {
      name: field.name,
      type: field.type,
      optional: field.required === undefined ? total === false : !field.required,
    };
  }
  return {
    name: cls.name,
    sourceFile: cls.sourceFile,
    fields: sortRecord(fields),
    extends: [],
    ...(total === 'unknown' ? { fieldOptionalityUnknown: true as const } : {}),
  };
}

/**
 * Check if a class is a `TypedDict`, directly or through a class that is, by
 * the simple name of each base.
 *
 * The surface marks the optionality of such a class as unknown
 * (`ApiInterface.fieldOptionalityUnknown`) when it is not a root `TypedDict`
 * (`isRootTypedDict`). Such a class gets keys from a different class, and its
 * body does not list them. The record has no `extends` for them: the compat
 * differ reads `extends` as a declared supertype, and a type checker accepts
 * a `TypedDict` by its keys.
 */
function isTypedDict(cls: PythonClass, allClasses: Map<string, PythonClass>, seen = new Set<string>()): boolean {
  if (hasBase(cls, DICT_BASES)) return true;
  if (seen.has(cls.name)) return false;
  seen.add(cls.name);
  return cls.bases.some((base) => {
    const parent = allClasses.get(base);
    return parent !== undefined && isTypedDict(parent, allClasses, seen);
  });
}

/** Check if a class is an exception class. */
function isExceptionClass(
  cls: PythonClass,
  allClasses: Map<string, PythonClass>,
  exceptionBases: Set<string>,
): boolean {
  if (hasBase(cls, exceptionBases)) return true;
  for (const base of cls.bases) {
    const parentCls = allClasses.get(base);
    if (parentCls && isExceptionClass(parentCls, allClasses, exceptionBases)) return true;
  }
  return false;
}

/** Parse Literal["a", "b", "c"] into member strings. */
function parseLiteralMembers(value: string): Record<string, string> | null {
  const match = value.match(/^Literal\[(.+)\]$/s);
  if (!match) return null;

  const inner = match[1];
  const members: Record<string, string> = {};

  // Split by comma, handling nested brackets
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of inner) {
    if (char === '[' || char === '(') depth++;
    else if (char === ']' || char === ')') depth--;
    else if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());

  for (const part of parts) {
    // Strip quotes
    const stripped = part.replace(/^["']|["']$/g, '');
    if (stripped) {
      members[stripped] = stripped;
    }
  }

  return Object.keys(members).length > 0 ? members : null;
}

/** Unwrap SyncOrAsync[T] → T. */
function unwrapReturnType(returnType: string): string {
  const syncOrAsyncMatch = returnType.match(/^SyncOrAsync\[(.+)\]$/);
  if (syncOrAsyncMatch) return syncOrAsyncMatch[1];
  const awaitableMatch = returnType.match(/^Awaitable\[(.+)\]$/);
  if (awaitableMatch) return awaitableMatch[1];
  return returnType;
}

// ---------------------------------------------------------------------------
// Surface builder
// ---------------------------------------------------------------------------

export function buildSurface(
  parsedFiles: ParsedPythonFile[],
  hints?: LanguageHints,
): {
  classes: Record<string, ApiClass>;
  interfaces: Record<string, ApiInterface>;
  typeAliases: Record<string, ApiTypeAlias>;
  enums: Record<string, ApiEnum>;
  exports: Record<string, string[]>;
} {
  const MODEL_BASES = new Set(hints?.modelBaseClasses ?? DEFAULT_MODEL_BASES);
  const EXCEPTION_BASES = new Set(hints?.exceptionBaseClasses ?? DEFAULT_EXCEPTION_BASES);

  const classes: Record<string, ApiClass> = {};
  const interfaces: Record<string, ApiInterface> = {};
  const typeAliases: Record<string, ApiTypeAlias> = {};
  const enums: Record<string, ApiEnum> = {};

  // Collect all classes for transitive base lookups
  const allClassesByName = new Map<string, PythonClass>();
  // A name that two classes of the SDK have is one record in the surface. The
  // constructor of such a name is not recorded (see `ConstructorParamsByName`).
  const declarationsByName = new Map<string, number>();
  for (const file of parsedFiles) {
    for (const cls of file.classes) {
      allClassesByName.set(cls.name, cls);
      declarationsByName.set(cls.name, (declarationsByName.get(cls.name) ?? 0) + 1);
    }
  }
  const statedConstructors = new ConstructorParamsByName();

  // Track protocol class names to skip sync/async impls
  const protocolNames = new Set<string>();
  for (const file of parsedFiles) {
    for (const cls of file.classes) {
      if (hasBase(cls, PROTOCOL_BASES)) {
        protocolNames.add(cls.name);
      }
    }
  }

  // Build export map from __all__ and file-level symbols
  const collector = new ExportCollector();

  for (const file of parsedFiles) {
    // Process type aliases
    for (const alias of file.typeAliases) {
      const literalMembers = parseLiteralMembers(alias.value);
      if (literalMembers) {
        // Literal type alias → ApiEnum
        enums[alias.name] = {
          name: alias.name,
          sourceFile: alias.sourceFile,
          members: sortRecord(literalMembers),
        };
        collector.add(alias.sourceFile, alias.name);
      } else {
        // Regular type alias → ApiTypeAlias
        typeAliases[alias.name] = {
          name: alias.name,
          sourceFile: alias.sourceFile,
          value: alias.value,
        };
        collector.add(alias.sourceFile, alias.name);
      }
    }

    // Process classes
    for (const cls of file.classes) {
      // 1. Protocol classes → ApiClass (canonical service)
      if (hasBase(cls, PROTOCOL_BASES)) {
        const apiMethods: Record<string, ApiMethod[]> = {};

        for (const method of cls.methods) {
          // Skip __init__ for protocols (they don't have constructors)
          if (method.name === '__init__') continue;

          const params: ApiParam[] = method.params.map((p) => ({
            name: p.name,
            type: p.type,
            optional: p.optional,
            ...(p.passingStyle ? { passingStyle: p.passingStyle } : {}),
          }));

          const returnType = unwrapReturnType(method.returnType);

          overloadsOf(apiMethods, method.name).push({
            name: method.name,
            params,
            returnType,
            async: method.isAsync,
          });
        }

        classes[cls.name] = {
          name: cls.name,
          sourceFile: cls.sourceFile,
          methods: sortRecord(apiMethods),
          properties: {},
          constructorParams: [],
        };
        collector.add(cls.sourceFile, cls.name);
        continue;
      }

      // 2. Root TypedDict classes → ApiInterface, with the optionality of
      //    each key. This check comes before the model check. A `TypedDict`
      //    stays a `TypedDict` when `hints.modelBaseClasses` lists it, and
      //    its keys have no default for the model branch to read.
      if (isRootTypedDict(cls, allClassesByName)) {
        interfaces[cls.name] = typedDictInterface(cls);
        collector.add(cls.sourceFile, cls.name);
        continue;
      }

      // 3. Model classes (BaseModel or configured model bases) → ApiInterface
      if (isModelClass(cls, allClassesByName, MODEL_BASES)) {
        const fields: Record<string, ApiField> = {};
        for (const field of cls.fields) {
          fields[field.name] = {
            name: field.name,
            type: field.type,
            optional: field.hasDefault,
          };
        }

        // Compute extends list: filter out model bases themselves
        const extendsArr = cls.bases.filter((b) => !MODEL_BASES.has(b) && allClassesByName.has(b));

        interfaces[cls.name] = {
          name: cls.name,
          sourceFile: cls.sourceFile,
          fields: sortRecord(fields),
          extends: extendsArr,
        };
        collector.add(cls.sourceFile, cls.name);
        continue;
      }

      // 3b. A class that names `TypedDict` and one more class → ApiInterface,
      //     with the unknown mark (see `isTypedDict`).
      if (hasBase(cls, DICT_BASES)) {
        const fields: Record<string, ApiField> = {};
        for (const field of cls.fields) {
          fields[field.name] = {
            name: field.name,
            type: field.type,
            optional: field.hasDefault,
          };
        }

        interfaces[cls.name] = {
          name: cls.name,
          sourceFile: cls.sourceFile,
          fields: sortRecord(fields),
          extends: [],
          fieldOptionalityUnknown: true,
        };
        collector.add(cls.sourceFile, cls.name);
        continue;
      }

      // 4. Exception classes → ApiClass
      if (isExceptionClass(cls, allClassesByName, EXCEPTION_BASES)) {
        const apiMethods: Record<string, ApiMethod[]> = {};
        // Extract any non-private, non-init methods
        for (const method of cls.methods) {
          if (method.name === '__init__') continue;
          const params: ApiParam[] = method.params.map((p) => ({
            name: p.name,
            type: p.type,
            optional: p.optional,
            ...(p.passingStyle ? { passingStyle: p.passingStyle } : {}),
          }));
          overloadsOf(apiMethods, method.name).push({
            name: method.name,
            params,
            returnType: unwrapReturnType(method.returnType),
            async: method.isAsync,
          });
        }

        // Exception fields as properties if they have annotations
        const fields: Record<string, ApiField> = {};
        for (const field of cls.fields) {
          fields[field.name] = {
            name: field.name,
            type: field.type,
            optional: field.hasDefault,
          };
        }

        classes[cls.name] = {
          name: cls.name,
          sourceFile: cls.sourceFile,
          methods: sortRecord(apiMethods),
          properties: {},
          constructorParams: [],
        };
        collector.add(cls.sourceFile, cls.name);
        continue;
      }

      // 4b. Dataclasses → ApiInterface. A `@dataclass`-decorated class is
      //     fundamentally a data-shape; its structural identity is the
      //     field set even when oagen also emits `from_dict` / `to_dict`
      //     helper methods on it. Without this branch the class falls
      //     through to category 5 (ApiClass with methods) and the field
      //     info is dropped — which prevents the compat differ from
      //     pairing renamed types structurally.
      if (isDataclass(cls) && cls.fields.length > 0) {
        const fields: Record<string, ApiField> = {};
        for (const field of cls.fields) {
          fields[field.name] = {
            name: field.name,
            type: field.type,
            optional: field.hasDefault,
          };
        }
        interfaces[cls.name] = {
          name: cls.name,
          sourceFile: cls.sourceFile,
          fields: sortRecord(fields),
          extends: [],
        };
        // The fields of a dataclass are the parameters of its `__init__`, in
        // declaration order. `fields` has sorted keys and cannot give it.
        statedConstructors.add(
          cls.name,
          declarationsByName.get(cls.name) === 1 ? dataclassConstructor(cls) : undefined,
        );
        collector.add(cls.sourceFile, cls.name);
        continue;
      }

      // 5. Other class with methods → ApiClass
      if (cls.methods.length > 0) {
        const apiMethods: Record<string, ApiMethod[]> = {};
        const constructorParams: ApiParam[] = [];

        for (const method of cls.methods) {
          if (method.name === '__init__') {
            constructorParams.push(
              ...method.params.map((p) => ({
                name: p.name,
                type: p.type,
                optional: p.optional,
                ...(p.passingStyle ? { passingStyle: p.passingStyle } : {}),
              })),
            );
            continue;
          }

          const params: ApiParam[] = method.params.map((p) => ({
            name: p.name,
            type: p.type,
            optional: p.optional,
            ...(p.passingStyle ? { passingStyle: p.passingStyle } : {}),
          }));
          overloadsOf(apiMethods, method.name).push({
            name: method.name,
            params,
            returnType: unwrapReturnType(method.returnType),
            async: method.isAsync,
          });
        }

        classes[cls.name] = {
          name: cls.name,
          sourceFile: cls.sourceFile,
          methods: sortRecord(apiMethods),
          properties: {},
          constructorParams,
        };
        collector.add(cls.sourceFile, cls.name);
        continue;
      }

      // 6. Class with only fields and no methods → ApiInterface
      if (cls.fields.length > 0) {
        const fields: Record<string, ApiField> = {};
        for (const field of cls.fields) {
          fields[field.name] = {
            name: field.name,
            type: field.type,
            optional: field.hasDefault,
          };
        }
        interfaces[cls.name] = {
          name: cls.name,
          sourceFile: cls.sourceFile,
          fields: sortRecord(fields),
          extends: [],
          ...(isTypedDict(cls, allClassesByName) ? { fieldOptionalityUnknown: true as const } : {}),
        };
        collector.add(cls.sourceFile, cls.name);
      }
    }

    // Add __all__ exports
    if (file.allExports.length > 0) {
      for (const name of file.allExports) {
        collector.add(file.sourceFile, name);
      }
    }
  }

  statedConstructors.writeTo(interfaces);

  const exports = collector.toRecord();

  return {
    classes: sortRecord(classes),
    interfaces: sortRecord(interfaces),
    typeAliases: sortRecord(typeAliases),
    enums: sortRecord(enums),
    exports: sortRecord(exports),
  };
}
