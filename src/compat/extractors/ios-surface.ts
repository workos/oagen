/**
 * Swift surface builder — transforms parsed Swift symbols into an ApiSurface.
 *
 * Classification rules:
 *  - A struct with no public methods is a data model → ApiInterface, with its
 *    stored properties as fields (Swift property names are the public API;
 *    wire names live in the private CodingKeys enum).
 *  - Anything with public methods is a service → ApiClass.
 *  - Extension-contributed members merge into their extended type; when the
 *    extended type's own declaration is hand-maintained (skipped by the
 *    parser), the extension entry stands alone with the extension's source
 *    file. This is how `WorkOSClient+Resources.swift` accessors survive
 *    manifest filtering while the hand-written client core does not.
 */

import type {
  ApiClass,
  ApiMethod,
  ApiParam,
  ApiProperty,
  ApiInterface,
  ApiField,
  ApiTypeAlias,
  ApiEnum,
} from '../types.js';
import type { SwiftTypeDecl, SwiftEnum, SwiftTypeAlias } from './ios-parser.js';
import { sortRecord, ExportCollector, overloadsOf, typeOnOneLine } from './shared.js';

interface MergedType {
  name: string;
  /** Kind of the type's own declaration; null when only extensions were seen. */
  declKind: 'struct' | 'class' | 'actor' | null;
  /** How many declarations other than an extension have the name. */
  declarations: number;
  properties: SwiftTypeDecl['properties'];
  methods: SwiftTypeDecl['methods'];
  initOverloads: SwiftTypeDecl['initOverloads'];
  initOverloadsComplete: SwiftTypeDecl['initOverloadsComplete'];
  sourceFile: string;
}

function mergeTypes(allTypes: SwiftTypeDecl[]): MergedType[] {
  const byName = new Map<string, MergedType>();
  for (const decl of allTypes) {
    let entry = byName.get(decl.name);
    if (!entry) {
      entry = {
        name: decl.name,
        declKind: null,
        declarations: 0,
        properties: [],
        methods: [],
        initOverloads: [],
        initOverloadsComplete: [],
        sourceFile: decl.sourceFile,
      };
      byName.set(decl.name, entry);
    }
    if (decl.kind !== 'extension') entry.declarations++;
    if (decl.kind !== 'extension' && entry.declKind === null) {
      entry.declKind = decl.kind;
      entry.sourceFile = decl.sourceFile;
    }
    entry.properties.push(...decl.properties);
    entry.methods.push(...decl.methods);
    entry.initOverloads.push(...decl.initOverloads);
    entry.initOverloadsComplete.push(...decl.initOverloadsComplete);
  }
  return [...byName.values()];
}

/**
 * The parameters of the memberwise initializer of a model struct, in
 * declaration order: the one public `init` whose parameters are all
 * properties of the struct. Swift takes the labels of a call in declaration
 * order, so the order is part of the API. `optional` is true for a parameter
 * with a default value.
 *
 * There is no result when the surface cannot name that initializer:
 *
 * - The parser could not read each parameter of a public `init` of the
 *   struct.
 * - No public `init`, or more than one, takes only properties of the struct.
 *   The initializer that Swift writes for a struct is not public.
 * - Two declarations of the SDK have the name. The surface merges them, and
 *   the initializer can be of one or of the other.
 */
function memberwiseInitializer(type: MergedType): ApiParam[] | undefined {
  if (type.declarations !== 1) return undefined;
  if (type.initOverloadsComplete.includes(false)) return undefined;
  const propertyNames = new Set(type.properties.map((prop) => prop.name));
  const candidates = type.initOverloads.filter(
    (params) => params.length > 0 && params.every((param) => propertyNames.has(param.name)),
  );
  if (candidates.length !== 1) return undefined;
  return candidates[0].map((param) => ({
    name: param.name,
    type: typeOnOneLine(param.type),
    optional: param.hasDefault,
    passingStyle: 'positional' as const,
  }));
}

// ---------------------------------------------------------------------------
// Surface builder
// ---------------------------------------------------------------------------

export function buildSurface(
  allTypes: SwiftTypeDecl[],
  allEnums: SwiftEnum[],
  allTypeAliases: SwiftTypeAlias[],
): {
  classes: Record<string, ApiClass>;
  interfaces: Record<string, ApiInterface>;
  typeAliases: Record<string, ApiTypeAlias>;
  enums: Record<string, ApiEnum>;
  exports: Record<string, string[]>;
} {
  const classes: Record<string, ApiClass> = {};
  const interfaces: Record<string, ApiInterface> = {};
  const typeAliases: Record<string, ApiTypeAlias> = {};
  const enums: Record<string, ApiEnum> = {};

  const collector = new ExportCollector();

  for (const type of mergeTypes(allTypes)) {
    // Data model: a struct (or struct-less property bag from extensions of a
    // struct) with no callable surface → interface with fields.
    if (type.declKind === 'struct' && type.methods.length === 0) {
      if (type.properties.length === 0) continue;
      const fields: Record<string, ApiField> = {};
      for (const prop of type.properties) {
        fields[prop.name] = {
          name: prop.name,
          type: prop.type,
          optional: prop.optional,
        };
      }
      const memberwise = memberwiseInitializer(type);
      interfaces[type.name] = {
        name: type.name,
        sourceFile: type.sourceFile,
        fields: sortRecord(fields),
        extends: [],
        ...(memberwise ? { constructorParams: memberwise } : {}),
      };
      collector.add(type.sourceFile, type.name);
      continue;
    }

    // Service / client surface → class with methods and properties.
    if (type.methods.length === 0 && type.properties.length === 0) continue;

    const methods: Record<string, ApiMethod[]> = {};
    for (const method of type.methods) {
      // Swift argument labels are required at the call site AND fixed in
      // declaration order, so parameters model as labeled positional args.
      const params: ApiParam[] = method.params.map((p) => ({
        name: p.name,
        type: p.type,
        optional: p.optional,
        passingStyle: 'positional' as const,
      }));

      overloadsOf(methods, method.name).push({
        name: method.name,
        params,
        returnType: method.returnType,
        async: method.async,
        isStatic: method.isStatic,
      });
    }

    const properties: Record<string, ApiProperty> = {};
    for (const prop of type.properties) {
      properties[prop.name] = {
        name: prop.name,
        type: prop.type,
        readonly: prop.readonly,
      };
    }

    const constructorParams: ApiParam[] = (type.initOverloads[0] ?? []).map((p) => ({
      name: p.name,
      type: p.type,
      optional: p.optional,
      passingStyle: 'positional' as const,
    }));

    classes[type.name] = {
      name: type.name,
      sourceFile: type.sourceFile,
      methods: sortRecord(methods),
      properties: sortRecord(properties),
      constructorParams,
    };
    collector.add(type.sourceFile, type.name);
  }

  for (const en of allEnums) {
    enums[en.name] = {
      name: en.name,
      sourceFile: en.sourceFile,
      members: sortRecord(en.members),
    };
    collector.add(en.sourceFile, en.name);
  }

  for (const ta of allTypeAliases) {
    typeAliases[ta.name] = {
      name: ta.name,
      sourceFile: ta.sourceFile,
      value: ta.value,
    };
    collector.add(ta.sourceFile, ta.name);
  }

  return {
    classes: sortRecord(classes),
    interfaces: sortRecord(interfaces),
    typeAliases: sortRecord(typeAliases),
    enums: sortRecord(enums),
    exports: sortRecord(collector.toRecord()),
  };
}
