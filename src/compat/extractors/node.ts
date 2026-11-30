import ts from 'typescript';
import { readFileSync } from 'node:fs';
import path, { resolve, relative } from 'node:path';
import { ExtractorError } from '../../errors.js';
import type {
  ApiSurface,
  Extractor,
  ApiClass,
  ApiMethod,
  ApiParam,
  ApiProperty,
  ApiInterface,
  ApiField,
  ApiTypeAlias,
  ApiEnum,
} from '../types.js';
import type { CompatSnapshot } from '../ir.js';
import { apiSurfaceToSnapshot } from '../ir.js';
import { nodeHints } from '../language-hints.js';
import { withoutRepeatedIntersectionMembers } from '../type-names.js';
import { sortRecord, overloadsOf } from './shared.js';

export const nodeExtractor: Extractor = {
  language: 'node',
  hints: nodeHints,

  async extractSnapshot(sdkPath: string): Promise<CompatSnapshot> {
    const surface = await this.extract(sdkPath);
    return apiSurfaceToSnapshot(surface);
  },

  async extract(sdkPath: string): Promise<ApiSurface> {
    sdkPath = resolve(sdkPath);
    const configPath = ts.findConfigFile(sdkPath, ts.sys.fileExists, 'tsconfig.json');
    if (!configPath)
      throw new ExtractorError(
        `No tsconfig.json found in ${sdkPath}`,
        `Create a tsconfig.json in "${sdkPath}" or verify the --sdk-path argument points to a TypeScript project root.`,
      );

    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsedConfig = ts.parseJsonConfigFileContent(configFile.config, ts.sys, sdkPath);
    const program = ts.createProgram(parsedConfig.fileNames, parsedConfig.options);
    const checker = program.getTypeChecker();

    const entryPoint = resolveEntryPoint(sdkPath, program);
    const entrySourceFile = program.getSourceFile(entryPoint);
    if (!entrySourceFile)
      throw new ExtractorError(
        `Entry point not found: ${entryPoint}`,
        `Ensure the file "${entryPoint}" exists and is included in the tsconfig.json "include" or "files" array.`,
      );

    const moduleSymbol = checker.getSymbolAtLocation(entrySourceFile);
    if (!moduleSymbol)
      throw new ExtractorError(
        'No exports found at entry point',
        `Verify that "${entryPoint}" has at least one \`export\` statement. The extractor needs public exports to build an API surface.`,
      );

    const exportedSymbols = checker.getExportsOfModule(moduleSymbol);

    const classes: Record<string, ApiClass> = {};
    const interfaces: Record<string, ApiInterface> = {};
    const typeAliases: Record<string, ApiTypeAlias> = {};
    const enums: Record<string, ApiEnum> = {};

    for (const sym of exportedSymbols) {
      const resolved = resolveAlias(sym, checker);
      const declarations = resolved.getDeclarations();
      if (!declarations || declarations.length === 0) continue;
      const decl = declarations[0];

      const sourceFile = relative(sdkPath, decl.getSourceFile().fileName);

      if (ts.isClassDeclaration(decl)) {
        classes[resolved.name] = { ...extractClass(resolved, checker), sourceFile };
      } else if (ts.isInterfaceDeclaration(decl)) {
        interfaces[resolved.name] = { ...extractInterface(resolved, checker, parsedConfig.options), sourceFile };
      } else if (ts.isTypeAliasDeclaration(decl)) {
        typeAliases[resolved.name] = { ...extractTypeAlias(resolved, checker, parsedConfig.options), sourceFile };
      } else if (ts.isEnumDeclaration(decl)) {
        enums[resolved.name] = { ...extractEnum(resolved, checker), sourceFile };
      }
    }

    // Follow property types on extracted classes to discover resource classes
    // (e.g., Client.widgets: Widgets → extract Widgets)
    followPropertyTypeClasses(exportedSymbols, checker, classes, sdkPath);

    const exports = buildExportMap(entrySourceFile, checker, sdkPath, program);

    return {
      language: 'node',
      extractedFrom: sdkPath,
      extractedAt: new Date().toISOString(),
      classes: sortRecord(classes),
      interfaces: sortRecord(interfaces),
      typeAliases: sortRecord(typeAliases),
      enums: sortRecord(enums),
      exports: sortRecord(exports),
    };
  },
};

function followPropertyTypeClasses(
  exportedSymbols: ts.Symbol[],
  checker: ts.TypeChecker,
  classes: Record<string, ApiClass>,
  sdkPath: string,
): void {
  // Build initial set of class symbols from exports
  const classSymbols = new Map<string, ts.Symbol>();
  for (const sym of exportedSymbols) {
    const resolved = resolveAlias(sym, checker);
    const decls = resolved.getDeclarations();
    if (decls?.some((d) => ts.isClassDeclaration(d))) {
      classSymbols.set(resolved.name, resolved);
    }
  }

  const toVisit = [...classSymbols.values()];
  const visited = new Set(classSymbols.keys());

  while (toVisit.length > 0) {
    const sym = toVisit.pop()!;
    const type = checker.getDeclaredTypeOfSymbol(sym);
    const decls = sym.getDeclarations();
    if (!decls || decls.length === 0) continue;

    for (const prop of type.getProperties()) {
      const propDecls = prop.getDeclarations();
      if (!propDecls || propDecls.length === 0) continue;
      const propDecl = propDecls[0];

      // Skip private/protected
      const modifiers = ts.canHaveModifiers(propDecl) ? ts.getModifiers(propDecl) : undefined;
      if (
        modifiers?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword)
      ) {
        continue;
      }

      const propType = checker.getTypeOfSymbolAtLocation(prop, propDecl);
      const propSymbol = propType.getSymbol();
      if (!propSymbol) continue;

      const propName = propSymbol.name;
      if (visited.has(propName)) continue;

      const propSymDecls = propSymbol.getDeclarations();
      if (!propSymDecls?.some((d) => ts.isClassDeclaration(d))) continue;

      // Found a class referenced by property type — extract it
      visited.add(propName);
      const sourceFile = relative(sdkPath, propSymDecls[0].getSourceFile().fileName);
      classes[propName] = { ...extractClass(propSymbol, checker), sourceFile };
      toVisit.push(propSymbol);
    }
  }
}

function resolveEntryPoint(sdkPath: string, program: ts.Program): string {
  const pkgPath = resolve(sdkPath, 'package.json');
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    // Check "exports" field first
    if (pkg.exports) {
      const mainExport =
        typeof pkg.exports === 'string'
          ? pkg.exports
          : (pkg.exports['.']?.import ?? pkg.exports['.']?.default ?? pkg.exports['.']);
      if (typeof mainExport === 'string') {
        const resolved = resolveSourceFile(sdkPath, mainExport, program);
        if (resolved) return resolved;
      }
    }
    // Fallback to "main"
    if (pkg.main) {
      const resolved = resolveSourceFile(sdkPath, pkg.main, program);
      if (resolved) return resolved;
    }
  } catch {
    // No package.json or invalid — fall through to default
  }

  // Default fallback
  const fallback = resolve(sdkPath, 'src/index.ts');
  if (program.getSourceFile(fallback)) return fallback;
  throw new ExtractorError(
    `No entry point found. Tried: package.json exports/main, src/index.ts`,
    `Add an "exports" or "main" field to package.json in "${sdkPath}", or create a src/index.ts file that re-exports the public API.`,
  );
}

function resolveSourceFile(sdkPath: string, entryPath: string, program: ts.Program): string | undefined {
  // Try the path as-is, then swap .js → .ts, then try index.ts
  const candidates = [
    resolve(sdkPath, entryPath),
    resolve(sdkPath, entryPath.replace(/\.js$/, '.ts')),
    resolve(sdkPath, entryPath.replace(/\.js$/, '/index.ts')),
  ];
  for (const candidate of candidates) {
    if (program.getSourceFile(candidate)) return candidate;
  }
  return undefined;
}

function resolveAlias(sym: ts.Symbol, checker: ts.TypeChecker): ts.Symbol {
  if (sym.flags & ts.SymbolFlags.Alias) {
    return checker.getAliasedSymbol(sym);
  }
  return sym;
}

function extractClass(sym: ts.Symbol, checker: ts.TypeChecker): ApiClass {
  const type = checker.getDeclaredTypeOfSymbol(sym);
  const methods: Record<string, ApiMethod[]> = {};
  const properties: Record<string, ApiProperty> = {};
  const constructorParams: ApiParam[] = [];
  let deprecationMessage: string | undefined;

  // Extract constructor params
  const declarations = sym.getDeclarations();
  if (declarations) {
    for (const decl of declarations) {
      if (ts.isClassDeclaration(decl)) {
        // Look for `@deprecated` in the class's JSDoc.  JSDoc nodes are
        // attached to the declaration's parent range; TS exposes them via
        // ts.getJSDocDeprecatedTag.
        const deprecatedTag = ts.getJSDocDeprecatedTag(decl);
        if (deprecatedTag) {
          const comment = deprecatedTag.comment;
          if (typeof comment === 'string') {
            deprecationMessage = comment.trim() || '';
          } else if (Array.isArray(comment)) {
            deprecationMessage =
              comment
                .map((c) => c.text)
                .join('')
                .trim() || '';
          } else {
            deprecationMessage = '';
          }
        }
        for (const member of decl.members) {
          if (ts.isConstructorDeclaration(member)) {
            for (const param of member.parameters) {
              const { name: paramName, isDestructured } = extractParameterInfo(param, param.name.getText());
              const paramType = param.type ? checker.typeToString(checker.getTypeFromTypeNode(param.type)) : 'any';
              constructorParams.push({
                name: paramName,
                type: paramType,
                optional: !!param.questionToken || !!param.initializer,
                passingStyle: isDestructured ? 'options_object' : 'positional',
              });
            }
          }
        }
      }
    }
  }

  // Extract methods and properties from the type
  for (const prop of type.getProperties()) {
    // Skip private/protected members
    const propDeclarations = prop.getDeclarations();
    if (propDeclarations && propDeclarations.length > 0) {
      const decl = propDeclarations[0];
      const modifiers = ts.canHaveModifiers(decl) ? ts.getModifiers(decl) : undefined;
      if (
        modifiers?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword)
      ) {
        continue;
      }
    }

    const propType = checker.getTypeOfSymbolAtLocation(prop, declarations![0]);
    const callSignatures = propType.getCallSignatures();

    if (callSignatures.length > 0) {
      const overloads = overloadsOf(methods, prop.name);
      // Extract ALL overloads, not just the first
      for (const sig of callSignatures) {
        overloads.push({
          name: prop.name,
          params: sig.getParameters().map((p) => extractParam(p, checker)),
          returnType: checker.typeToString(sig.getReturnType()),
          async: checker.typeToString(sig.getReturnType()).startsWith('Promise<'),
        });
      }
    } else {
      const typeStr = checker.typeToString(propType);
      const isReadonly = propDeclarations?.some((d) => {
        const mods = ts.canHaveModifiers(d) ? ts.getModifiers(d) : undefined;
        return mods?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword);
      });
      properties[prop.name] = {
        name: prop.name,
        type: typeStr,
        readonly: !!isReadonly,
      };
    }
  }

  return {
    name: sym.name,
    methods: sortRecord(methods),
    properties: sortRecord(properties),
    constructorParams,
    ...(deprecationMessage !== undefined && { deprecationMessage }),
  };
}

function extractParam(sym: ts.Symbol, checker: ts.TypeChecker): ApiParam {
  const decl = sym.getDeclarations()?.[0];
  const isOptional = decl && ts.isParameter(decl) ? !!decl.questionToken || !!decl.initializer : false;
  const type = checker.getTypeOfSymbolAtLocation(sym, decl!);
  const { name, isDestructured } = extractParameterInfo(decl, sym.name);
  const typeStr = checker.typeToString(type);

  // Detect options object pattern:
  // - destructured object binding ({a, b}: Options)
  // - single non-primitive param with an object/interface type
  let passingStyle: ApiParam['passingStyle'];
  if (isDestructured) {
    passingStyle = 'options_object';
  } else {
    const resolvedType = checker.getTypeOfSymbolAtLocation(sym, decl!);
    // An optional param (`options?: Options`) has type `Options | undefined`,
    // a union — which is neither a class/interface nor a TypeFlags.Object — so
    // strip the nullable arm before the object-like check. Without this an
    // all-optional options param reads as 'positional', which makes the next
    // regeneration drop its baseline and rename the options type.
    const objectType = checker.getNonNullableType(resolvedType);
    const isObjectLike = objectType.isClassOrInterface() || (objectType.getFlags() & ts.TypeFlags.Object) !== 0;
    const isPrimitive = [
      'string',
      'number',
      'boolean',
      'undefined',
      'null',
      'void',
      'never',
      'any',
      'unknown',
    ].includes(typeStr);
    if (isObjectLike && !isPrimitive && !typeStr.startsWith('Promise<')) {
      passingStyle = 'options_object';
    } else {
      passingStyle = 'positional';
    }
  }

  return {
    name,
    type: typeStr,
    optional: isOptional,
    passingStyle,
  };
}

function extractParameterInfo(
  decl: ts.Declaration | undefined,
  fallback: string,
): { name: string; isDestructured: boolean } {
  if (!decl || !ts.isParameter(decl)) return { name: fallback, isDestructured: false };
  if (ts.isIdentifier(decl.name)) return { name: decl.name.text, isDestructured: false };

  const parentWithParameters = decl.parent as ts.Node & { parameters?: ts.NodeArray<ts.ParameterDeclaration> };
  const index = parentWithParameters.parameters?.indexOf(decl) ?? -1;
  const suffix = index > 0 ? String(index) : '';

  if (ts.isObjectBindingPattern(decl.name)) return { name: `options${suffix}`, isDestructured: true };
  if (ts.isArrayBindingPattern(decl.name)) return { name: `args${suffix}`, isDestructured: false };

  return { name: fallback, isDestructured: false };
}

function extractInterface(sym: ts.Symbol, checker: ts.TypeChecker, options: ts.CompilerOptions): ApiInterface {
  const type = checker.getDeclaredTypeOfSymbol(sym);
  const fields: Record<string, ApiField> = {};
  const extendsNames: string[] = [];

  // Get extends clauses
  const declarations = sym.getDeclarations();
  if (declarations) {
    for (const decl of declarations) {
      if (ts.isInterfaceDeclaration(decl) && decl.heritageClauses) {
        for (const clause of decl.heritageClauses) {
          for (const typeExpr of clause.types) {
            extendsNames.push(typeExpr.getText());
          }
        }
      }
    }
  }

  for (const prop of type.getProperties()) {
    const propType = checker.getTypeOfSymbolAtLocation(prop, declarations![0]);
    const propDecl = prop.getDeclarations()?.[0];
    const isOptional = propDecl && ts.isPropertySignature(propDecl) ? !!propDecl.questionToken : false;
    // The type text is decided by the `?` of the member's property signature,
    // as it always has been: every baseline holds it so, and a text read any
    // other way would diff against them. So a member that is optional without
    // one (a method signature `retry?(): void`, a member inherited through
    // `Partial<Base>`) keeps its `| undefined`, and `a?: string | undefined`
    // loses its own under exactOptionalPropertyTypes.
    let typeStr = checker.typeToString(propType);
    if (isOptional) {
      typeStr = stripUndefined(typeStr);
    }
    // What the member is, whatever its spelling: its optionality, which a `?`
    // on a property signature always sets, and its type, recorded beside the
    // text above where the two differ.
    const member = resolvedMember(prop, declarations![0], checker, options);
    fields[prop.name] = {
      name: prop.name,
      type: typeStr,
      optional: member.optional,
      ...(member.type !== typeStr ? { resolvedType: member.type } : {}),
    };
  }

  // Fallback: walk AST declaration members for fields that type.getProperties() missed.
  // This handles generic interfaces (e.g., List<T>) where the checker may not resolve
  // all properties when the type parameter is unbound.
  if (declarations) {
    for (const decl of declarations) {
      if (ts.isInterfaceDeclaration(decl)) {
        for (const member of decl.members) {
          if (ts.isPropertySignature(member) && member.name) {
            const memberName = member.name.getText();
            if (!fields[memberName]) {
              const memberType = member.type ? checker.typeToString(checker.getTypeFromTypeNode(member.type)) : 'any';
              const isOpt = !!member.questionToken;
              fields[memberName] = {
                name: memberName,
                type: isOpt ? stripUndefined(memberType) : memberType,
                optional: isOpt,
              };
            }
          }
        }
      }
    }
  }

  const unnamed = unnamedMembers(type, checker);
  return {
    name: sym.name,
    fields: sortRecord(fields),
    extends: extendsNames.sort(),
    hasUnlistedMembers: unnamed.length > 0,
    ...(unnamed.length > 0 ? { unlistedMembers: unnamed } : {}),
    ...typeParameterNames(sym),
  };
}

function extractTypeAlias(sym: ts.Symbol, checker: ts.TypeChecker, options: ts.CompilerOptions): ApiTypeAlias {
  const type = checker.getDeclaredTypeOfSymbol(sym);
  return {
    name: sym.name,
    value: checker.typeToString(type, undefined, ts.TypeFormatFlags.InTypeAlias | ts.TypeFormatFlags.NoTruncation),
    ...objectAliasMembers(sym, type, checker, options),
    ...typeParameterNames(sym),
  };
}

/**
 * The names of the type parameters an interface or a type alias takes, in
 * order: `Page<T, Cursor = string>` takes `T` and `Cursor`. No key for a type
 * that takes none.
 *
 * A constraint and a default are left out. Neither changes which type an
 * instantiation written with every argument stands for, and the checker
 * prints every argument (`Page<Pet>` is recorded as `Page<Pet, string>`). The
 * order does: the same text hands its arguments to other parameters once two
 * of them trade places.
 */
function typeParameterNames(sym: ts.Symbol): { typeParameters?: string[] } {
  for (const declaration of sym.getDeclarations() ?? []) {
    if (!ts.isInterfaceDeclaration(declaration) && !ts.isTypeAliasDeclaration(declaration)) continue;
    // Every declaration of a merged interface takes the same ones.
    const names = declaration.typeParameters?.map((parameter) => parameter.name.text) ?? [];
    return names.length > 0 ? { typeParameters: names } : {};
  }
  return {};
}

/**
 * The members and supertypes of an alias that names an object shape of its
 * own, read as an interface's are:
 *
 *  - an object type: `type Options = { name: string }`;
 *  - what a mapped type comes to: `Omit<Pet, 'id'>`, `Partial<Options>`,
 *    `Record<'a' | 'b', string>`, `{ [K in Keys]?: string }`, an
 *    instantiation of a generic object alias (`Page<Pet>`);
 *  - an intersection of object types: `Base & { name: string }`,
 *    `Omit<Pet, 'id'> & Extra`.
 *
 * The fields are every member the checker resolves for the alias, the members
 * of an intersection's named types included, as an interface's fields include
 * the ones it inherits. Each is read off the resolved member and off none of
 * its declarations (see `resolvedMember`), so two aliases that accept the
 * same values record the same fields however each is written. The supertypes
 * are the references an intersection is written with, as an interface's
 * `extends` are. Whether the alias has more than the fields list
 * (`hasUnlistedMembers`) is said as for an interface, and is also true when a
 * member was left out of them (see `isNamedPublicMember`). Such a member has
 * no text here, so `unlistedMembers` is then left out as well.
 *
 * Nothing for any other alias, which the surface records by name and value:
 *
 *  - another declared type under a second name (`type Old = New`), whose
 *    members are that type's own;
 *  - an instantiation of an interface or a class (`Promise<Pet>`, `Pet[]`,
 *    `Map<string, Pet>`), a tuple, a function or constructor type;
 *  - a union, a primitive, a literal, a type parameter, a conditional type
 *    that is not resolved, and an intersection with any of these
 *    (`A & (B | C)`, `string & { brand: true }`, `T & { name: string }`).
 */
function objectAliasMembers(
  sym: ts.Symbol,
  type: ts.Type,
  checker: ts.TypeChecker,
  options: ts.CompilerOptions,
): Pick<ApiTypeAlias, 'fields' | 'extends' | 'hasUnlistedMembers' | 'unlistedMembers'> {
  const declaration = sym.getDeclarations()?.find(ts.isTypeAliasDeclaration);
  if (!declaration) return {};
  const value = withoutParentheses(declaration.type);
  if (ts.isTypeReferenceNode(value) && !value.typeArguments) return {};
  if (!(type.isIntersection() ? type.types.every(isObjectShape) : isOwnObjectShape(type))) return {};

  const fields: Record<string, ApiField> = {};
  let leftOut = false;
  for (const prop of type.getProperties()) {
    if (isNamedPublicMember(prop)) fields[prop.name] = resolvedMember(prop, declaration, checker, options);
    else leftOut = true;
  }
  const written = ts.isIntersectionTypeNode(value) ? value.types.map(withoutParentheses) : [];
  const unnamed = unnamedMembers(type, checker);
  return {
    fields: sortRecord(fields),
    extends: written
      .filter(ts.isTypeReferenceNode)
      .map((member) => member.getText())
      .sort(),
    hasUnlistedMembers: leftOut || unnamed.length > 0,
    ...(!leftOut && unnamed.length > 0 ? { unlistedMembers: unnamed } : {}),
  };
}

/**
 * What a value of the type may carry that no named member says, each as a
 * text: an index signature (`[key: string]: unknown`, what
 * `Record<string, string>` comes to), a call signature
 * (`(attempt: number): void`) and a construct signature
 * (`new (name: string): Pet`), the type's own and the ones it inherits. A
 * caller may then pass keys, or a function, that the fields do not list.
 *
 * The texts are the checker's, so two declarations that differ in layout or
 * comments give the same ones. An index signature is written with `key` for
 * its parameter, whatever the source names it; the signatures stand in the
 * order the type has them, which is the order overloads are tried in.
 */
function unnamedMembers(type: ts.Type, checker: ts.TypeChecker): string[] {
  const flags = ts.TypeFormatFlags.NoTruncation;
  const text = (of: ts.Type): string => checker.typeToString(of, undefined, flags);
  return [
    ...checker
      .getIndexInfosOfType(type)
      .map((info) => `${info.isReadonly ? 'readonly ' : ''}[key: ${text(info.keyType)}]: ${text(info.type)}`),
    ...type
      .getCallSignatures()
      .map((signature) => checker.signatureToString(signature, undefined, flags, ts.SignatureKind.Call)),
    ...type
      .getConstructSignatures()
      .map((signature) => checker.signatureToString(signature, undefined, flags, ts.SignatureKind.Construct)),
  ];
}

/**
 * A member of a resolved type, an alias's or an interface's: its optionality
 * and its type text as the checker resolves them, never as one of its
 * declarations writes them. An alias's field is this; an interface's field
 * keeps the text baselines hold and carries this one beside it. A
 * member can have several declarations that disagree (the parts of an
 * intersection: `{ a?: string } & { a: string | undefined }` is a required
 * `a`), or one that says something else than the member does (a mapped type:
 * every member of `Partial<Base>` is optional, none of `Required<Base>` is).
 *
 * The type text is the checker's, less the `undefined` that optionality
 * itself adds. Without `exactOptionalPropertyTypes` an optional member's type
 * always admits `undefined`, written or not (`a?: string` and
 * `a?: string | undefined` are one type), so it is left out, as it is from an
 * interface's optional property. With the option the checker adds none, and
 * an `undefined` in the text is one the SDK wrote: `a?: string | undefined`
 * accepts a value `a?: string` does not, and the two are recorded apart. A
 * required member's text is never touched: `a: string | undefined` is not
 * `a: string`.
 *
 * A member two parts of an intersection declare with one inline type
 * resolves to that type intersected with itself, which is that type
 * (`withoutRepeatedIntersectionMembers`).
 */
function resolvedMember(
  prop: ts.Symbol,
  location: ts.Node,
  checker: ts.TypeChecker,
  options: ts.CompilerOptions,
): ApiField {
  const optional = isOptionalMember(prop);
  const typeStr = withoutRepeatedIntersectionMembers(
    checker.typeToString(checker.getTypeOfSymbolAtLocation(prop, location)),
  );
  return {
    name: prop.name,
    type: optional && options.exactOptionalPropertyTypes !== true ? stripUndefined(typeStr) : typeStr,
    optional,
  };
}

function withoutParentheses(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? withoutParentheses(node.type) : node;
}

/**
 * A member a caller reads or writes by name: not one keyed by a symbol
 * (`[Symbol.iterator]`, which the checker names with a number that is not
 * stable from one program to the next), and not a `#private`, `private` or
 * `protected` member of a class an intersection takes in.
 */
function isNamedPublicMember(prop: ts.Symbol): boolean {
  const escapedName = prop.escapedName as string;
  if (escapedName.startsWith('__@') || escapedName.startsWith('__#')) return false;
  return !prop.getDeclarations()?.some((declaration) => {
    const modifiers = ts.canHaveModifiers(declaration) ? ts.getModifiers(declaration) : undefined;
    return modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword,
    );
  });
}

/** An object type of any kind that is not called or constructed: an
 *  interface, a class, an object literal type, a mapped type's result. Not a
 *  union, a primitive, a type parameter or a function. */
function isObjectShape(type: ts.Type): boolean {
  return (
    (type.getFlags() & ts.TypeFlags.Object) !== 0 &&
    type.getCallSignatures().length === 0 &&
    type.getConstructSignatures().length === 0
  );
}

/** An object shape no declaration names: an object literal type or a mapped
 *  type's result, and not an interface, a class, an array or a tuple, each of
 *  which is a declared type (or an instantiation of one). */
function isOwnObjectShape(type: ts.Type): boolean {
  const objectFlags = isObjectShape(type) ? (type as ts.ObjectType).objectFlags : 0;
  return (
    (objectFlags & (ts.ObjectFlags.Anonymous | ts.ObjectFlags.Mapped)) !== 0 &&
    (objectFlags & (ts.ObjectFlags.ClassOrInterface | ts.ObjectFlags.Reference | ts.ObjectFlags.Tuple)) === 0
  );
}

/** Whether a caller may leave the member out, as the checker resolved it: a
 *  `?` on any kind of member, and what a mapped type made optional. */
function isOptionalMember(prop: ts.Symbol): boolean {
  return (prop.getFlags() & ts.SymbolFlags.Optional) !== 0;
}

function extractEnum(sym: ts.Symbol, checker: ts.TypeChecker): ApiEnum {
  const members: Record<string, string | number> = {};
  const type = checker.getDeclaredTypeOfSymbol(sym);

  if (type.isUnion()) {
    for (const memberType of type.types) {
      if (memberType.symbol) {
        const constValue = checker.getConstantValue(memberType.symbol.getDeclarations()![0] as ts.EnumMember);
        if (constValue !== undefined) {
          members[memberType.symbol.name] = constValue;
        }
      }
    }
  }

  return {
    name: sym.name,
    members: sortRecord(members),
  };
}

function buildExportMap(
  entryFile: ts.SourceFile,
  checker: ts.TypeChecker,
  sdkPath: string,
  program: ts.Program,
): Record<string, string[]> {
  const exports: Record<string, string[]> = {};
  const visited = new Set<string>();

  function walk(sourceFile: ts.SourceFile): void {
    const absPath = sourceFile.fileName;
    if (visited.has(absPath)) return;
    visited.add(absPath);

    const relPath = relative(sdkPath, absPath);
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (moduleSymbol) {
      const names = checker.getExportsOfModule(moduleSymbol).map((s) => s.name);
      if (names.length > 0) {
        exports[relPath] = names.sort();
      }
    }

    for (const stmt of sourceFile.statements) {
      if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = stmt.moduleSpecifier.text;
        const resolved = resolveSourceFile(path.dirname(absPath), target, program);
        if (resolved) {
          const targetFile = program.getSourceFile(resolved);
          if (targetFile) {
            walk(targetFile);
          }
        }
      }
    }
  }

  walk(entryFile);
  return exports;
}

function stripUndefined(typeStr: string): string {
  return typeStr.replace(/\s*\|\s*undefined$/, '').replace(/^undefined\s*\|\s*/, '');
}
