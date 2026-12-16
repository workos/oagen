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
  LocalNames,
} from '../types.js';
import type { CompatSnapshot } from '../ir.js';
import { apiSurfaceToSnapshot } from '../ir.js';
import { nodeHints } from '../language-hints.js';
import { identifiersIn, withoutRepeatedIntersectionMembers } from '../type-names.js';
import { createProgramWithSharedLibraries } from './node-program.js';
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
    const program = createProgramWithSharedLibraries(parsedConfig.fileNames, parsedConfig.options);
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

    // What `localNames` is told from, once every type is extracted: the
    // declarations the surface records, and the type parameters in scope
    // where each parameter is declared.
    const recorded = new Set<ts.Node>();
    const typeParameters: TypeParametersOfParameters = new Map();
    const classOf = (symbol: ts.Symbol): ApiClass => {
      recordUnderItsName(symbol, ts.isClassDeclaration, recorded);
      return extractClass(symbol, checker, typeParameters);
    };

    for (const sym of exportedSymbols) {
      const resolved = resolveAlias(sym, checker);
      const declarations = resolved.getDeclarations();
      if (!declarations || declarations.length === 0) continue;
      const decl = declarations[0];

      const sourceFile = relative(sdkPath, decl.getSourceFile().fileName);

      if (ts.isClassDeclaration(decl)) {
        classes[resolved.name] = { ...classOf(resolved), sourceFile };
      } else if (ts.isInterfaceDeclaration(decl)) {
        recordUnderItsName(resolved, ts.isInterfaceDeclaration, recorded);
        interfaces[resolved.name] = { ...extractInterface(resolved, checker, parsedConfig.options), sourceFile };
      } else if (ts.isTypeAliasDeclaration(decl)) {
        recordUnderItsName(resolved, ts.isTypeAliasDeclaration, recorded);
        typeAliases[resolved.name] = { ...extractTypeAlias(resolved, checker, parsedConfig.options), sourceFile };
      } else if (ts.isEnumDeclaration(decl)) {
        recordUnderItsName(resolved, ts.isEnumDeclaration, recorded);
        enums[resolved.name] = { ...extractEnum(resolved, checker), sourceFile };
      }
    }

    // Follow property types on extracted classes to discover resource classes
    // (e.g., Client.widgets: Widgets → extract Widgets)
    followPropertyTypeClasses(exportedSymbols, checker, classes, sdkPath, classOf);

    listLocalNames({ classes, interfaces, typeAliases }, localNamesIn(program, checker, recorded), typeParameters);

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
  classOf: (symbol: ts.Symbol) => ApiClass,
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
      classes[propName] = { ...classOf(propSymbol), sourceFile };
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

function extractClass(sym: ts.Symbol, checker: ts.TypeChecker, typeParameters: TypeParametersOfParameters): ApiClass {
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
            const inScope = typeParametersInScope([member]);
            for (const param of member.parameters) {
              const { name: paramName, isDestructured } = extractParameterInfo(param, param.name.getText());
              const paramType = param.type
                ? checker.typeToString(
                    checker.getTypeFromTypeNode(param.type),
                    undefined,
                    ts.TypeFormatFlags.NoTruncation,
                  )
                : 'any';
              const constructorParam: ApiParam = {
                name: paramName,
                type: paramType,
                optional: !!param.questionToken || !!param.initializer,
                passingStyle: isDestructured ? 'options_object' : 'positional',
              };
              constructorParams.push(constructorParam);
              typeParameters.set(constructorParam, inScope);
            }
          }
        }
      }
    }
  }

  // Extract methods and properties from the type. A private or a protected
  // member is not in the surface, and it has no effect on the name of
  // another member.
  const members = type.getProperties().filter((prop) => !isPrivateOrProtected(prop));
  const nameOf = memberNames(members, checker);
  for (const prop of members) {
    const propDeclarations = prop.getDeclarations();
    const name = nameOf(prop);
    const propType = checker.getTypeOfSymbolAtLocation(prop, declarations![0]);
    const callSignatures = propType.getCallSignatures();

    if (callSignatures.length > 0) {
      const overloads = overloadsOf(methods, name);
      // Extract ALL overloads, not just the first
      for (const sig of callSignatures) {
        // A parameter's type may name a type parameter of the signature or of
        // the class the method is read on, whichever class declares it.
        const inScope = typeParametersInScope([sig.getDeclaration(), ...(declarations ?? [])]);
        const params = sig.getParameters().map((p) => extractParam(p, checker));
        for (const param of params) typeParameters.set(param, inScope);
        const returnType = checker.typeToString(sig.getReturnType(), undefined, ts.TypeFormatFlags.NoTruncation);
        overloads.push({
          name,
          params,
          returnType,
          async: returnType.startsWith('Promise<'),
        });
      }
    } else {
      const typeStr = checker.typeToString(propType);
      const isReadonly = propDeclarations?.some((d) => {
        const mods = ts.canHaveModifiers(d) ? ts.getModifiers(d) : undefined;
        return mods?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword);
      });
      properties[name] = {
        name,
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

/** Whether the first declaration of a class member has the `private` or the `protected` modifier. */
function isPrivateOrProtected(member: ts.Symbol): boolean {
  const declaration = member.getDeclarations()?.[0];
  const modifiers = declaration && ts.canHaveModifiers(declaration) ? ts.getModifiers(declaration) : undefined;
  return (
    modifiers?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword) ===
    true
  );
}

function extractParam(sym: ts.Symbol, checker: ts.TypeChecker): ApiParam {
  const decl = sym.getDeclarations()?.[0];
  const isOptional = decl && ts.isParameter(decl) ? !!decl.questionToken || !!decl.initializer : false;
  const type = checker.getTypeOfSymbolAtLocation(sym, decl!);
  const { name, isDestructured } = extractParameterInfo(decl, sym.name);
  // The emitter can use an inline parameter type verbatim. An ellipsis
  // from the checker's display text would make the generated method invalid.
  const typeStr = checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation);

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

  const members = type.getProperties();
  const nameOf = memberNames(members, checker);
  for (const prop of members) {
    const name = nameOf(prop);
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
    const member = resolvedMember(prop, name, declarations![0], checker, options);
    fields[name] = {
      name,
      type: typeStr,
      optional: member.optional,
      ...(member.type !== typeStr ? { resolvedType: member.type } : {}),
    };
  }

  // Fallback: walk AST declaration members for fields that type.getProperties() missed.
  // This handles generic interfaces (e.g., List<T>) where the checker may not resolve
  // all properties when the type parameter is unbound.
  //
  // A name is read as the source writes it. A member that a symbol keys is
  // the exception: it has the one name that `memberNames` gives it, and the
  // loop above recorded it under that name. Its text in the source is not a
  // second name (`[each]` for a constant that holds `Symbol.asyncIterator`).
  if (declarations) {
    for (const decl of declarations) {
      if (ts.isInterfaceDeclaration(decl)) {
        for (const member of decl.members) {
          if (ts.isPropertySignature(member) && member.name) {
            const keyed = ts.isComputedPropertyName(member.name) ? checker.getSymbolAtLocation(member.name) : undefined;
            const memberName = keyed !== undefined && isKeyedBySymbol(keyed) ? nameOf(keyed) : member.name.getText();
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
  const members = type.getProperties();
  const nameOf = memberNames(members, checker);
  for (const prop of members) {
    const name = nameOf(prop);
    if (isNamedPublicMember(prop)) fields[name] = resolvedMember(prop, name, declaration, checker, options);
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
  name: string,
  location: ts.Node,
  checker: ts.TypeChecker,
  options: ts.CompilerOptions,
): ApiField {
  const optional = isOptionalMember(prop);
  const typeStr = withoutRepeatedIntersectionMembers(
    checker.typeToString(checker.getTypeOfSymbolAtLocation(prop, location)),
  );
  return {
    name,
    type: optional && options.exactOptionalPropertyTypes !== true ? stripUndefined(typeStr) : typeStr,
    optional,
  };
}

function withoutParentheses(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? withoutParentheses(node.type) : node;
}

/** The start of the name that the type checker gives a member that a symbol keys: `__@iterator@12`. */
const SYMBOL_KEY_PREFIX = '__@';

/**
 * Whether a `unique symbol` keys the member: `[Symbol.iterator]`, or `[tag]`
 * for a `unique symbol` that the SDK declares. The type checker puts an
 * underscore before a string key that starts with two underscores. Thus no
 * string key has this prefix.
 */
function isKeyedBySymbol(member: ts.Symbol): boolean {
  return (member.escapedName as string).startsWith(SYMBOL_KEY_PREFIX);
}

/**
 * The name that the surface records for each member of one type. Each place
 * that records a member of a class, an interface or a type alias asks this
 * function.
 *
 * A member with a string key or a number key has the name of the type
 * checker. A member that a symbol keys does not: the type checker names it
 * `__@<name>@<id>`, and the id counts the symbols that the type checker used
 * before. A declaration that the extractor reads earlier changes the id. Its
 * name here is the key in brackets:
 *
 *  - `[Symbol.asyncIterator]` for a well-known symbol, which is a
 *    `unique symbol` member of the global `SymbolConstructor`;
 *  - `[tag]` for a `unique symbol` that the SDK declares, by the name of that
 *    symbol.
 *
 * The name comes from the symbol of the key, not from the text of the
 * declaration. Thus a constant that holds `Symbol.asyncIterator`, a member
 * that a library class declares and a member of a mapped type get the same
 * name as `[Symbol.asyncIterator]` written in place.
 *
 * Two members of one type can come to one name: two symbols with the name
 * `tag` from two modules, or a symbol and the string key `'[tag]'`. Each
 * symbol-keyed member of them then takes the text of its declaration
 * (`[a.tag]`, `[b.tag]`). If two names are still equal, each of these members
 * keeps the name of the type checker. That name is not stable. A member with
 * a string key always keeps its name.
 */
function memberNames(members: readonly ts.Symbol[], checker: ts.TypeChecker): (member: ts.Symbol) => string {
  const names = new Map<ts.Symbol, string>(members.map((member) => [member, nameFromKey(member, checker)]));
  const otherNames = [(member: ts.Symbol) => checker.symbolToString(member), (member: ts.Symbol) => member.name];
  for (const otherName of otherNames) {
    const count = new Map<string, number>();
    for (const name of names.values()) count.set(name, (count.get(name) ?? 0) + 1);
    for (const [member, name] of names) {
      if ((count.get(name) ?? 0) > 1 && isKeyedBySymbol(member)) names.set(member, otherName(member));
    }
  }
  // A member that the type does not list has no other member to share a name with.
  return (member) => names.get(member) ?? nameFromKey(member, checker);
}

/** The name of one member from its key, before a check for two equal names. */
function nameFromKey(member: ts.Symbol, checker: ts.TypeChecker): string {
  if (!isKeyedBySymbol(member)) return member.name;
  const checkerName = member.escapedName as string;
  const id = checkerName.lastIndexOf('@');
  if (id <= SYMBOL_KEY_PREFIX.length) return member.name;
  const key = ts.unescapeLeadingUnderscores(checkerName.slice(SYMBOL_KEY_PREFIX.length, id) as ts.__String);
  return isWellKnownSymbol(key, checkerName, checker) ? `[Symbol.${key}]` : `[${key}]`;
}

/**
 * Whether the well-known symbol `Symbol.<key>` keys a member that the type
 * checker names `checkerName`. A well-known symbol is a `unique symbol`
 * member of the global `SymbolConstructor`, a member that the SDK adds in a
 * `declare global` included. An interface with that name in a module is not
 * the global one.
 *
 * The type of a `unique symbol` holds the name that the type checker gives a
 * member that the symbol keys. The function reads the type of one member of
 * `SymbolConstructor` only. Thus it makes no type that the program did not
 * make already, except for a symbol of the SDK with the name of a well-known
 * symbol.
 */
function isWellKnownSymbol(key: string, checkerName: string, checker: ts.TypeChecker): boolean {
  const constructor = checker.resolveName('SymbolConstructor', undefined, ts.SymbolFlags.Interface, false);
  const wellKnown = constructor && checker.getDeclaredTypeOfSymbol(constructor).getProperty(key);
  const type = wellKnown && checker.getTypeOfSymbol(wellKnown);
  return (
    type !== undefined &&
    (type.flags & ts.TypeFlags.UniqueESSymbol) !== 0 &&
    (type as ts.UniqueESSymbolType).escapedName === checkerName
  );
}

/**
 * A member a caller reads or writes by name: not one keyed by a symbol
 * (`[Symbol.iterator]`), and not a `#private`, `private` or `protected`
 * member of a class an intersection takes in.
 *
 * A member that a symbol keys has a stable name (`memberNames`), and an
 * interface and a class record it. An alias does not: the differ takes a
 * name in brackets on an alias for a string key (`isStringKey` in
 * `type-graph.ts`), because an alias records the names of the type checker
 * only.
 */
function isNamedPublicMember(prop: ts.Symbol): boolean {
  const escapedName = prop.escapedName as string;
  if (isKeyedBySymbol(prop) || escapedName.startsWith('__#')) return false;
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

// ---------------------------------------------------------------------------
// Local names: what a type text names that the surface does not record
// ---------------------------------------------------------------------------
//
// The checker prints a type by its name, and a surface holds that text. For a
// type the entry point exports, the surface also holds the declaration, under
// the same name. A text may as well name what the SDK declares and the surface
// leaves out: a type parameter of the method or of its class, an interface a
// module keeps to itself, a member of a namespace. Nothing then says that the
// same text in the next release stands for the same type.
//
// So each carrier of a type text lists those names (`localNames`), each with
// the text of what it stands for where one says all of it.
//
// A name is listed by what the SDK's own sources declare under it, not by
// what the checker resolved the text from: the text is all a reader of the
// surface has, and one name may stand for several declarations (an interface
// two modules each keep to themselves, a member of two namespaces, which the
// checker prints without its namespace). Every one of them is listed under the
// name, so a text that reads the same stands for the same types only when
// none of them changed.

/** How a text uses a name: as a type, as the namespace a qualified name
 *  starts with (`Models` in `Models.Pet`), or as a value (`typeof defaults`,
 *  a computed key). A declaration answers only for the uses it can stand for:
 *  an interface is no value, a variable no type. */
type NameMeaning = 'type' | 'namespace' | 'value';

const NAME_MEANINGS: readonly NameMeaning[] = ['type', 'namespace', 'value'];

interface NameUse {
  name: string;
  meaning: NameMeaning;
}

/** One thing a name stands for in the SDK's own sources. */
interface LocalBinding {
  /** What it is, as a text two surfaces can compare. Undefined when no text
   *  the extractor has says all of it. */
  text?: string;
  /** The names that text uses in turn. */
  uses: readonly NameUse[];
}

const WITHOUT_TEXT: LocalBinding = { uses: [] };

/** The type parameters in scope where a parameter is declared, by name. */
type TypeParametersInScope = ReadonlyMap<string, readonly LocalBinding[]>;

/** The same for each parameter the extractor recorded. */
type TypeParametersOfParameters = Map<ApiParam, TypeParametersInScope>;

/** The local names a carrier's type texts use (`LocalNames`); undefined when
 *  they use none. */
type LocalNamesReader = (
  texts: readonly (string | undefined)[],
  inScope?: TypeParametersInScope,
) => LocalNames | undefined;

/** Prints a declaration as two surfaces can compare it: without comments,
 *  and laid out the same however the source is. */
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

/**
 * Note the declarations of `symbol` the surface records under the symbol's
 * name: the ones of the kind it was read as (`isKind`) that are written with
 * that name. A class merged with a namespace is recorded as the class, and
 * `export default interface Pet` under `default`, though every text says
 * `Pet`: neither the namespace nor that `Pet` is in the surface.
 */
function recordUnderItsName(symbol: ts.Symbol, isKind: (node: ts.Node) => boolean, recorded: Set<ts.Node>): void {
  for (const declaration of symbol.getDeclarations() ?? []) {
    const name = ts.getNameOfDeclaration(declaration);
    if (isKind(declaration) && name !== undefined && ts.isIdentifier(name) && name.text === symbol.name) {
      recorded.add(declaration);
    }
  }
}

/**
 * The type parameters in scope at each of `from`: the ones the node itself
 * declares and the ones each node around it does, by name.
 *
 * Each stands for the whole list that declares it, with the kind of
 * declaration in front where it is not a signature's: `<T extends string, U = T>`
 * for a method's, `class <T extends string>` for a class's. A caller depends
 * on all of it. `get<'a'>(…)` and `PetsClient<'a'>` stop compiling when the
 * constraint narrows, when the parameters trade places and when one is added
 * without a default, and a `T` that moved from the class to the method is no
 * longer chosen where the client is built.
 *
 * A name several of them declare (a method's `T` under a class's `T`, a
 * class's `T` beside the `T` of the class a method is inherited from) lists
 * them all: the text does not say which one it means.
 *
 * A JavaScript declaration takes its type parameters from a comment
 * (`@template T`), which is no list to print: each has no text.
 */
function typeParametersInScope(from: readonly (ts.Node | undefined)[]): TypeParametersInScope {
  const inScope = new Map<string, LocalBinding[]>();
  const seen = new Set<ts.Node>();
  for (const start of from) {
    for (let node = start; node !== undefined && !seen.has(node); node = node.parent) {
      seen.add(node);
      if (!takesTypeParameters(node)) continue;
      const declared = ts.getEffectiveTypeParameterDeclarations(node);
      if (declared.length === 0) continue;
      const written = node.typeParameters;
      const binding =
        written === undefined
          ? WITHOUT_TEXT
          : {
              text: `${typeParameterOwner(node)}${printer.printList(ts.ListFormat.TypeParameters, written, node.getSourceFile())}`,
              uses: written.flatMap(namesUsedIn),
            };
      for (const parameter of declared) {
        const bindings = inScope.get(parameter.name.text);
        if (bindings) bindings.push(binding);
        else inScope.set(parameter.name.text, [binding]);
      }
    }
  }
  return inScope;
}

/** A declaration that may take type parameters: a class, an interface, a
 *  type alias, and anything with a signature. */
function takesTypeParameters(
  node: ts.Node,
): node is ts.SignatureDeclaration | ts.ClassLikeDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration {
  return (
    ts.isFunctionLike(node) ||
    ts.isClassLike(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node)
  );
}

/** What stands before a type-parameter list in its text: the kind of the
 *  declaration, for one whose type arguments are not chosen call by call. */
function typeParameterOwner(node: ts.Node): string {
  if (ts.isClassLike(node)) return 'class ';
  if (ts.isInterfaceDeclaration(node)) return 'interface ';
  if (ts.isTypeAliasDeclaration(node)) return 'type ';
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) return 'function ';
  return '';
}

/**
 * The names a type or a declaration uses, each with how it is used: the name
 * a type reference starts with (`Filter`, `Models` in `Models.Pet`), the one
 * a `typeof` or an `extends` clause does, and any other identifier that is
 * not the name of what stands around it (a computed key `[tag]`, an enum
 * member's initializer). The name of a member, of a parameter or of the
 * declaration itself is no use of it.
 *
 * `import("./filters").Filter` names a module by its path. No name stands for
 * that, so it is told as a use of `import`, which nothing declares.
 *
 * Nothing is left out for being declared inside (`<V>(value: V) => void`): a
 * reader of the text meets `V` as it meets any other name.
 */
function namesUsedIn(root: ts.Node): NameUse[] {
  const uses: NameUse[] = [];
  // The nodes still to read, in no order that matters: a declaration may be
  // deeper than a call stack is (a long chain of `+`).
  const pending: ts.Node[] = [root];
  const start = (name: ts.Node, meaning: NameMeaning): void => {
    let first = name;
    let qualified = false;
    while (ts.isQualifiedName(first) || ts.isPropertyAccessExpression(first)) {
      first = ts.isQualifiedName(first) ? first.left : first.expression;
      qualified = true;
    }
    if (ts.isIdentifier(first)) {
      uses.push({ name: first.text, meaning: qualified && meaning === 'type' ? 'namespace' : meaning });
    } else {
      pending.push(first);
    }
  };
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (ts.isTypeReferenceNode(node)) {
      start(node.typeName, 'type');
      pending.push(...(node.typeArguments ?? []));
    } else if (ts.isExpressionWithTypeArguments(node)) {
      start(node.expression, 'type');
      pending.push(...(node.typeArguments ?? []));
    } else if (ts.isTypeQueryNode(node)) {
      start(node.exprName, 'value');
      pending.push(...(node.typeArguments ?? []));
    } else if (ts.isImportTypeNode(node)) {
      uses.push({ name: 'import', meaning: 'value' });
      pending.push(...(node.typeArguments ?? []));
    } else if (ts.isIdentifier(node)) {
      if (!isNameOfItsParent(node)) uses.push({ name: node.text, meaning: 'value' });
    } else {
      ts.forEachChild(node, (child) => {
        pending.push(child);
      });
    }
  }
  return uses;
}

/** Whether an identifier names what stands around it and uses nothing: a
 *  declaration, a member, a parameter, the member a `.` reads, the parameter a
 *  type predicate is about. `{ limit }` in a value names a member and uses
 *  the variable at once. */
function isNameOfItsParent(identifier: ts.Identifier): boolean {
  const parent = identifier.parent as ts.Node & { name?: ts.Node };
  if (parent === undefined || ts.isShorthandPropertyAssignment(parent)) return false;
  if (parent.name === identifier) return true;
  if (ts.isQualifiedName(parent)) return parent.right === identifier;
  return ts.isTypePredicateNode(parent) && parent.parameterName === identifier;
}

/**
 * A type text as TypeScript reads it: the type it writes, with the source it
 * was read from, or undefined for a text that is not one type. The checker
 * cuts a long union short (`"a" | "b" | ... 34 more ... | "z"`) and prints a
 * class with no name as `(Anonymous class)`; neither is a type a reader of
 * the surface can take apart.
 */
function typeWrittenBy(text: string): { source: string; type: ts.TypeNode } | undefined {
  const source = `type _ = ${text}`;
  const file = ts.createSourceFile('text.ts', source, ts.ScriptTarget.Latest, /* setParentNodes */ true);
  const [statement] = file.statements;
  return file.statements.length === 1 && ts.isTypeAliasDeclaration(statement)
    ? { source, type: statement.type }
    : undefined;
}

/** Whether a source text parses with no error. One the compiler cannot say
 *  that of is not known to. */
function hasNoSyntaxError(source: string): boolean {
  try {
    return ts.transpileModule(source, { reportDiagnostics: true }).diagnostics?.length === 0;
  } catch {
    return false;
  }
}

/**
 * A reader of the local names type texts use, over the SDK's own sources.
 *
 * What a name stands for is every declaration under that name in a source
 * file of the SDK (not the language's library, not another package's) that
 * the surface does not record under it (`recorded`):
 *
 *  - an interface, a type alias, an enum and a variable, with the
 *    declaration as its text when it stands at the top of a module or of a
 *    namespace. One inside a function may use what is in scope there, which
 *    its text alone does not say. A variable is what a `typeof` names, and
 *    its statement says its type: by the annotation, or by the value it is
 *    given, whose own names are followed in turn
 *    (`export const Kind = { A: 'a' } as const` under
 *    `type Kind = (typeof Kind)[keyof typeof Kind]`);
 *  - a class, a namespace and a function, with no text: a class's is not
 *    compared (a snapshot never takes two classes of one name for one type),
 *    a namespace is as much as it holds, and what a function returns may be
 *    in its body. A class written without a name is known by the variable it
 *    is assigned to (`const Pet = class { … }`), as the checker prints it;
 *  - an import under another name than the SDK declaration it stands for
 *    (`import { Species as S }`, a default import, `import * as filters`),
 *    with no text: the name then says nothing of what to compare;
 *  - in a JavaScript file, where a function may be a class and a comment
 *    declares a type: a function and a variable as a type too, and a
 *    `@typedef` or a `@callback`, each with no text.
 *
 * A type parameter is told by scope instead, where a parameter is declared
 * (`inScope`): the same `T` is another one on the next method.
 *
 * The names a listed text uses are listed in turn, so that a reader can
 * follow it: `interface Filter { species: Species }` lists `Species` beside
 * `Filter` where the surface does not record it.
 */
function localNamesIn(program: ts.Program, checker: ts.TypeChecker, recorded: ReadonlySet<ts.Node>): LocalNamesReader {
  // A declaration the name stands for, or undefined for one with no text.
  const declared: Record<NameMeaning, Map<string, (ts.Node | undefined)[]>> = {
    type: new Map(),
    namespace: new Map(),
    value: new Map(),
  };
  const declare = (name: string, meanings: readonly NameMeaning[], written?: ts.Node): void => {
    for (const meaning of meanings) {
      const bindings = declared[meaning].get(name);
      if (bindings) bindings.push(written);
      else declared[meaning].set(name, [written]);
    }
  };
  const isOwn = (file: ts.SourceFile): boolean =>
    !program.isSourceFileDefaultLibrary(file) && !program.isSourceFileFromExternalLibrary(file);

  // An import that stands for a declaration of the SDK under another name.
  // One the checker cannot follow (a package that is not installed where the
  // SDK is read) is another package's unless it is written as a path.
  const standsForAnotherName = (name: ts.Identifier): boolean => {
    const local = checker.getSymbolAtLocation(name);
    const target = local !== undefined && local.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(local) : local;
    const declarations = target?.getDeclarations() ?? [];
    if (declarations.length === 0) return isImportedByPath(name);
    if (declarations.every((declaration) => !isOwn(declaration.getSourceFile()))) return false;
    return declarations.some((declaration) => {
      const written = ts.getNameOfDeclaration(declaration);
      return written === undefined || !ts.isIdentifier(written) || written.text !== name.text;
    });
  };

  const read = (node: ts.Node, isJavaScript: boolean): void => {
    if (recorded.has(node)) {
      // Recorded under this name: what is inside it may still declare more.
    } else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      declare(node.name.text, ['type'], node);
    } else if (ts.isEnumDeclaration(node)) {
      declare(node.name.text, NAME_MEANINGS, node);
    } else if (ts.isClassLike(node)) {
      // A class with no name is printed by the variable it is assigned to,
      // and `export default class { … }` as `default`.
      const name = node.name ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name : undefined);
      if (name !== undefined && ts.isIdentifier(name)) declare(name.text, ['type', 'value']);
      else if (name === undefined && ts.isClassDeclaration(node)) declare('default', ['type', 'value']);
    } else if (ts.isModuleDeclaration(node)) {
      const isNamespace = ts.isIdentifier(node.name) && (node.flags & ts.NodeFlags.GlobalAugmentation) === 0;
      if (isNamespace) declare(node.name.text, ['namespace', 'value']);
    } else if (
      ts.isVariableDeclaration(node) ||
      ts.isBindingElement(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node)
    ) {
      // A variable's text is its whole statement: `const`, and what it is
      // given, decide its type.
      const statement = ts.isVariableDeclaration(node) ? node.parent.parent : undefined;
      const written = statement !== undefined && ts.isVariableStatement(statement) ? statement : undefined;
      if (node.name && ts.isIdentifier(node.name)) {
        declare(node.name.text, isJavaScript ? ['type', 'value'] : ['value'], written);
      }
    } else if (
      ts.isImportSpecifier(node) ||
      ts.isImportClause(node) ||
      ts.isNamespaceImport(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isNamespaceExportDeclaration(node)
    ) {
      if (node.name && standsForAnotherName(node.name)) declare(node.name.text, NAME_MEANINGS);
    }
  };
  for (const file of program.getSourceFiles()) {
    if (!isOwn(file)) continue;
    const isJavaScript = (file.flags & ts.NodeFlags.JavaScriptFile) !== 0;
    // Every node of the file, in no order that matters: a source file may be
    // deeper than a call stack is.
    const pending: ts.Node[] = [file];
    while (pending.length > 0) {
      const node = pending.pop()!;
      read(node, isJavaScript);
      ts.forEachChild(node, (child) => {
        pending.push(child);
      });
    }
    if (!isJavaScript) continue;
    // A type a comment declares is no node of the file's statements: it is
    // asked of the checker, as one of the types in scope in the file.
    for (const symbol of checker.getSymbolsInScope(file, ts.SymbolFlags.Type)) {
      const isDeclaredHere = symbol
        .getDeclarations()
        ?.some(
          (declaration) =>
            declaration.getSourceFile() === file &&
            (ts.isJSDocTypedefTag(declaration) || ts.isJSDocCallbackTag(declaration)),
        );
      if (isDeclaredHere) declare(symbol.name, ['type']);
    }
  }

  // Each declaration is printed and read once, when a text first names it.
  const written = new Map<ts.Node, LocalBinding>();
  const bindingOf = (declaration: ts.Node | undefined): LocalBinding => {
    if (declaration === undefined || !isAtTheTopOfAModule(declaration)) return WITHOUT_TEXT;
    let binding = written.get(declaration);
    if (binding === undefined) {
      const text = printer.printNode(ts.EmitHint.Unspecified, declaration, declaration.getSourceFile());
      binding = { text, uses: namesUsedIn(declaration) };
      written.set(declaration, binding);
    }
    return binding;
  };

  // Each text is read once. The text is read as TypeScript, so a member's
  // name and a word of a string literal are no use of anything
  // (`{ filter: Filter }` uses `Filter` once). Most texts name nothing local:
  // a text none of whose words may be is parsed, to see that it is a type,
  // and not checked or walked.
  const typeOfText = new Map<string, ReturnType<typeof typeWrittenBy> | null>();
  const usesOfText = new Map<string, readonly NameUse[] | null>();
  /** The names a text uses; undefined for a text that does not read as one type. */
  const usesIn = (text: string, mayNameSomethingLocal: boolean): readonly NameUse[] | undefined => {
    let written = typeOfText.get(text);
    if (written === undefined) {
      written = typeWrittenBy(text) ?? null;
      typeOfText.set(text, written);
    }
    if (written === null) return undefined;
    if (!mayNameSomethingLocal) return [];
    let uses = usesOfText.get(text);
    if (uses === undefined) {
      uses = hasNoSyntaxError(written.source) ? namesUsedIn(written.type) : null;
      usesOfText.set(text, uses);
    }
    return uses ?? undefined;
  };

  return (texts, inScope) => {
    const mayBeLocal = (name: string): boolean =>
      name === 'import' || inScope?.has(name) === true || NAME_MEANINGS.some((meaning) => declared[meaning].has(name));
    const listed = new Map<string, Set<LocalBinding>>();
    const list = (name: string, binding: LocalBinding): void => {
      const ofTheName = listed.get(name);
      if (ofTheName) ofTheName.add(binding);
      else listed.set(name, new Set([binding]));
    };
    const pending: NameUse[] = [];
    for (const text of texts) {
      if (typeof text !== 'string') continue;
      const words = identifiersIn(text);
      const uses = usesIn(text, words.some(mayBeLocal));
      // A text that does not read as a type says nothing of what its words
      // are: each is listed with no text, and none is then known to be one
      // type in two surfaces.
      if (uses === undefined) for (const word of words) list(word, WITHOUT_TEXT);
      else pending.push(...uses);
    }

    const asked = new Set<string>();
    for (let next = 0; next < pending.length; next++) {
      const { name, meaning } = pending[next];
      const use = `${meaning} ${name}`;
      if (asked.has(use)) continue;
      asked.add(use);
      const bindings =
        name === 'import'
          ? [WITHOUT_TEXT]
          : [
              ...((meaning === 'type' && inScope?.get(name)) || []),
              ...(declared[meaning].get(name) ?? []).map(bindingOf),
            ];
      for (const binding of bindings) {
        list(name, binding);
        pending.push(...binding.uses);
      }
    }
    if (listed.size === 0) return undefined;

    // One text for a name, whatever order its declarations were met in; none
    // when one of them has none.
    const textOf = (bindings: ReadonlySet<LocalBinding>): string | null => {
      const texts = new Set<string>();
      for (const binding of bindings) {
        if (binding.text === undefined) return null;
        texts.add(binding.text);
      }
      return [...texts].sort().join('\n');
    };
    return Object.fromEntries(
      [...listed]
        .sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0))
        .map(([name, bindings]) => [name, textOf(bindings)]),
    );
  };
}

/** A module named by where it is: `./filters`, `../models`, `..`, `/abs/x`. */
const MODULE_PATH = /^(?:\.{1,2}(?:\/|$)|\/)/;

/**
 * Whether the import that binds `name` names its module by a path
 * (`./filters`, `../models`), which is a module of the SDK, and not by a
 * package's name. An `export as namespace` and an `import x = a.b` name no
 * package either.
 */
function isImportedByPath(name: ts.Identifier): boolean {
  for (let node: ts.Node = name; node !== undefined; node = node.parent) {
    const specifier = ts.isImportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
        ? node.moduleReference.expression
        : undefined;
    if (specifier !== undefined) return !ts.isStringLiteralLike(specifier) || MODULE_PATH.test(specifier.text);
  }
  return true;
}

/** Whether a declaration stands at the top of a module, or of a namespace at
 *  the top of one: where nothing is in scope that its text does not name. */
function isAtTheTopOfAModule(declaration: ts.Node): boolean {
  for (let parent = declaration.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isSourceFile(parent)) return true;
    if (!ts.isModuleBlock(parent) && !ts.isModuleDeclaration(parent)) return false;
  }
  return false;
}

/**
 * Write `localNames` on every carrier of a type text the differ reads a name
 * out of: a parameter, a field, and an interface or a type alias for the
 * texts it holds itself. Left out where the texts use no local name.
 */
function listLocalNames(
  surface: Pick<ApiSurface, 'classes' | 'interfaces' | 'typeAliases'>,
  namesIn: LocalNamesReader,
  typeParameters: TypeParametersOfParameters,
): void {
  const list = (
    carrier: { localNames?: LocalNames },
    texts: readonly (string | undefined)[],
    inScope?: TypeParametersInScope,
  ): void => {
    const names = namesIn(texts, inScope);
    if (names !== undefined) carrier.localNames = names;
  };
  for (const cls of Object.values(surface.classes)) {
    const methods = Object.values(cls.methods).flat();
    for (const param of [...cls.constructorParams, ...methods.flatMap((method) => method.params)]) {
      list(param, [param.type], typeParameters.get(param));
    }
  }
  // A member no field lists is recorded as it is written in its type
  // (`[key: string]: unknown`), which is a type once it stands in one.
  const asTypes = (members: readonly string[] | undefined): string[] =>
    (members ?? []).map((member) => `{ ${member} }`);
  for (const iface of Object.values(surface.interfaces)) {
    list(iface, [...iface.extends, ...asTypes(iface.unlistedMembers)]);
    for (const field of Object.values(iface.fields)) list(field, [field.type, field.resolvedType]);
  }
  for (const alias of Object.values(surface.typeAliases)) {
    list(alias, [alias.value, ...(alias.extends ?? []), ...asTypes(alias.unlistedMembers)]);
    for (const field of Object.values(alias.fields ?? {})) list(field, [field.type, field.resolvedType]);
  }
}
