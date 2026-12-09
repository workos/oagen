/**
 * Decides, with each module of a Python SDK in view, whether a name that one
 * module takes from another module is an ordinary name: a class, a function
 * or a plain value, and no special form of `typing` or of `dataclasses`.
 *
 * The reader of a dataclass reads one module (`readDataclassInit`), and it
 * records each name that it takes from another module
 * (`PythonExternalNames`). Each module tells what its own names are
 * (`moduleNamesOf`). `PythonSdkNames` puts the two together.
 */
import type { AnnotationSyntax, ModuleScope, PythonExternalNames, Reader } from './python-module-scope.js';
import {
  ExternalNames,
  NO_NAMES,
  SPECIAL_FORM_NAMES,
  declaresSpecialForms,
  isTypeValue,
  resolveName,
  valueKind,
} from './python-module-scope.js';

// ---------------------------------------------------------------------------
// The names of one module
// ---------------------------------------------------------------------------

/** What the top-level statements of a module tell the reader of another module. */
export interface PythonModuleNames {
  /** The names that the module binds to a special form, to a value that is
   *  not plain for sure, or in a way that the reader cannot follow. */
  special: string[];
  /** The names that the module binds to a plain value that is no type for
   *  sure: a string, or a value that can be one. */
  data: string[];
  /** The names that the module takes from other modules. `local` is special
   *  when one of `names` is, and when the reader does not know one of
   *  `modules`. It is no type when one of `names` is none.
   *  `from .compat import CV as Var` gives `Var`, `['CV']` and `['.compat']`. */
  imported: { local: string; names: string[]; modules: string[] }[];
  /** The modules that the module takes each name of: `from .compat import *`. */
  starModules: string[];
  /** The module gives names that the reader cannot see: it has a `__getattr__`
   *  function that does more than import a name. */
  dynamic: boolean;
}

/** Returns what the top-level names of a module tell the reader of another module (see `PythonModuleNames`). */
export function moduleNamesOf(scope: ModuleScope, syntax: AnnotationSyntax): PythonModuleNames {
  // Each statement of the module counts: another module reads the names
  // after the module ran.
  const reader: Reader = { scope, syntax, before: Number.POSITIVE_INFINITY };
  const special: string[] = [];
  const data: string[] = [];
  const imported: PythonModuleNames['imported'] = [];
  for (const name of scope.bindings.keys()) {
    const resolved = resolveName(reader, name);
    if (resolved === undefined || resolved.kind === 'form') {
      special.push(name);
    } else if (resolved.kind === 'external') {
      imported.push({ local: name, names: [resolved.name], modules: [resolved.module] });
    } else if (resolved.kind === 'value') {
      // A value that is not plain for sure can be a `Field` or `MISSING`.
      // A plain value can still be one of the names in it: `A if FLAG else B`.
      const external = new ExternalNames();
      if (valueKind(reader, resolved.node, NO_NAMES, external) === undefined) {
        special.push(name);
        continue;
      }
      if (!isTypeValue(reader, resolved.node, external)) data.push(name);
      const { names, modules } = external.toRecord();
      if (!external.isEmpty) imported.push({ local: name, names, modules });
    }
  }
  return { special, data, imported, starModules: [...scope.starModules], dynamic: scope.hasOpenGetattr };
}

// ---------------------------------------------------------------------------
// The names of the SDK
// ---------------------------------------------------------------------------

/**
 * The modules of the standard library that give types and constants to a
 * model. No name of them stands for a special form: not a name of the
 * module, and not an attribute of a class of it. That is the result of a scan
 * of each one in CPython 3.10, 3.12 and 3.14. A name of each other module
 * that is no file of the SDK is one that the reader cannot follow.
 */
const LIBRARY_MODULES: ReadonlySet<string> = new Set([
  'abc',
  'builtins',
  'collections',
  'collections.abc',
  'datetime',
  'decimal',
  'enum',
  'fractions',
  'ipaddress',
  'numbers',
  'os',
  'os.path',
  'pathlib',
  're',
  'types',
  'uuid',
  'zoneinfo',
]);

/** A module of the SDK, as `PythonSdkNames` reads it. */
export interface PythonModuleFile {
  /** The path of the file from the root of the SDK. */
  sourceFile: string;
  moduleNames: PythonModuleNames;
}

/** The path of a module without `.py` and without `__init__`: `src/acme/models`, and `src/acme` for the package. */
function modulePathOf(sourceFile: string): { segments: string[]; isPackage: boolean } {
  const segments = sourceFile.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.');
  const file = (segments.pop() ?? '').replace(/\.py$/, '');
  if (file === '__init__') return { segments, isPackage: true };
  return { segments: [...segments, file], isPackage: false };
}

/**
 * Decides whether the names that a reading takes from other modules are
 * ordinary names (`PythonExternalNames`).
 *
 * A name of another module is wrong as an ordinary name when that module
 * gives it to a special form: `CV = ClassVar` in `compat.py`, then
 * `from .compat import CV`. This class does not follow each import to its
 * declaration. It answers from two facts, and each one is on the safe side:
 *
 * - The name. A name is special when some module of the SDK binds it to a
 *   special form, to a value that is not plain for sure, or in a way that the
 *   reader cannot follow. So is a name that a module gives to such a name
 *   (`from .compat import CV as Var`), and the name of each special form.
 * - The module. The reader knows a module when it is a file of the SDK that
 *   the extractor read, or a module of `LIBRARY_MODULES`. A name of each
 *   other module can stand for a special form under a name of its own.
 */
export class PythonSdkNames {
  /** The modules of the SDK by path: `src/acme/models`. */
  private readonly paths = new Set<string>();
  /** The paths of the modules by each name that an `import` can give them: `acme.models`. */
  private readonly byName = new Map<string, string[]>();
  /** The modules that can give a name which no statement of the SDK binds. */
  private readonly open = new Set<string>();
  private readonly special = new Set<string>(SPECIAL_FORM_NAMES);
  /** The names that some module binds to a plain value that is no type for sure. */
  private readonly data = new Set<string>();

  constructor(files: readonly PythonModuleFile[]) {
    const packages = new Set<string>();
    for (const file of files) {
      const { segments, isPackage } = modulePathOf(file.sourceFile);
      const path = segments.join('/');
      if (isPackage) packages.add(path);
      this.paths.add(path);
    }
    // `acme.models` is `src/acme/models` when `src` is no package: Python
    // then takes `src` for a directory that it finds modules in.
    for (const path of this.paths) {
      const segments = path === '' ? [] : path.split('/');
      for (let start = 0; start < segments.length; start++) {
        if (packages.has(segments.slice(0, start).join('/'))) continue;
        const name = segments.slice(start).join('.');
        this.byName.set(name, [...(this.byName.get(name) ?? []), path]);
      }
    }

    // A module is open when it has a `__getattr__` function, and when it
    // takes each name of a module that the reader does not know.
    const starImports: { path: string; from: string; module: string }[] = [];
    for (const file of files) {
      const path = modulePathOf(file.sourceFile).segments.join('/');
      if (file.moduleNames.dynamic) this.open.add(path);
      for (const module of file.moduleNames.starModules) starImports.push({ path, from: file.sourceFile, module });
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const { path, from, module } of starImports) {
        if (this.open.has(path) || declaresSpecialForms(module) || this.knows(from, module)) continue;
        this.open.add(path);
        grew = true;
      }
    }

    for (const file of files) {
      for (const name of file.moduleNames.special) this.special.add(name);
      for (const name of file.moduleNames.data) this.data.add(name);
    }
    // A module can pass a name on under a second name.
    grew = true;
    while (grew) {
      grew = false;
      for (const file of files) {
        for (const { local, names, modules } of file.moduleNames.imported) {
          if (!this.special.has(local) && !this.areOrdinary(file.sourceFile, { names, modules, types: [] })) {
            this.special.add(local);
            grew = true;
          }
          if (!this.data.has(local) && names.some((name) => this.data.has(name))) {
            this.data.add(local);
            grew = true;
          }
        }
      }
    }
  }

  /** Returns the paths of the modules of the SDK that `module` can be, as the file `from` imports it. */
  private resolve(from: string, module: string): string[] {
    if (!module.startsWith('.')) return this.byName.get(module) ?? [];
    // `.models` is a module of the package of the file, and each more dot goes one package up.
    const dots = module.length - module.replace(/^\.+/, '').length;
    const origin = modulePathOf(from);
    const base = origin.isPackage ? origin.segments : origin.segments.slice(0, -1);
    if (dots - 1 > base.length) return [];
    const rest = module.slice(dots).split('.').filter(Boolean);
    const path = [...base.slice(0, base.length - (dots - 1)), ...rest].join('/');
    return this.paths.has(path) ? [path] : [];
  }

  /** Whether the reader knows each name of `module`: by the statements of a file of the SDK, or because the module has no special form. */
  private knows(from: string, module: string): boolean {
    const paths = this.resolve(from, module);
    if (paths.length > 0) return paths.every((path) => !this.open.has(path));
    return LIBRARY_MODULES.has(module);
  }

  /**
   * Returns true when each name is an ordinary name for sure: a class, a
   * function or a plain value, and a type where the reading needs one.
   */
  areOrdinary(sourceFile: string, external: PythonExternalNames): boolean {
    return (
      external.modules.every((module) => this.knows(sourceFile, module)) &&
      external.names.every((name) => !this.special.has(name)) &&
      external.types.every((name) => !this.data.has(name))
    );
  }
}
