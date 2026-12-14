/**
 * Rich compatibility IR for cross-language compatibility verification.
 *
 * These types represent the public API surface of an SDK in a language-aware,
 * machine-readable format. They extend the basic ApiSurface with richer
 * parameter semantics, sensitivity flags, and provenance metadata.
 */

import type { CompatPolicyHints } from './policy.js';

/** Language identifier for emitter targets. */
export type LanguageId = 'node' | 'php' | 'python' | 'ruby' | 'go' | 'kotlin' | 'dotnet' | 'elixir' | 'rust' | 'ios';

/** A full compatibility snapshot of an SDK's public API surface. */
export interface CompatSnapshot {
  schemaVersion: string;
  source: {
    specSha?: string;
    extractedAt: string;
    /** Language the snapshot was extracted for. Older snapshots omit this;
     *  the differ falls back to no type-form normalization when absent. */
    language?: LanguageId;
  };
  policies: CompatPolicyHints;
  symbols: CompatSymbol[];
}

/** Kind of public API symbol. */
export type CompatSymbolKind =
  | 'service_accessor'
  | 'callable'
  | 'constructor'
  | 'field'
  | 'property'
  | 'enum'
  | 'enum_member'
  | 'alias';

/** Visibility level of a symbol. */
export type CompatVisibility = 'public' | 'protected' | 'internal';

/** Stability classification of a symbol. */
export type CompatStability = 'stable' | 'unstable' | 'deprecated';

/** How the symbol was generated. */
export type CompatSourceKind =
  | 'generated_service_wrapper'
  | 'generated_model_constructor'
  | 'generated_resource_constructor'
  | 'generated_enum'
  | 'compat_alias';

/** A single public API symbol with its full metadata. */
export interface CompatSymbol {
  id: string;
  kind: CompatSymbolKind;
  fqName: string;
  ownerFqName?: string;
  displayName: string;
  visibility: CompatVisibility;
  stability: CompatStability;
  sourceKind: CompatSourceKind;
  operationId?: string;
  schemaName?: string;
  route?: {
    method: string;
    path: string;
  };
  parameters?: CompatParameter[];
  returns?: CompatTypeRef;
  /** Type reference for field/property symbols. */
  typeRef?: CompatTypeRef;
  /** Value for enum member symbols. */
  value?: string | number;
  /** Whether a callable is a static/type-level method. Absent when the
   *  extractor does not capture staticness; the classifier only compares
   *  it when both snapshots define it, so older snapshots never diff. */
  isStatic?: boolean;
  /** On a `field`: whether a caller that builds the owning type may leave the
   *  field out (`false` for a required field). Absent on every other kind,
   *  when the extractor cannot tell (see `ApiInterface.fieldOptionalityUnknown`)
   *  and in snapshots written before the key existed; the differ reads it
   *  only where it is defined, so older snapshots never diff on it. */
  optional?: boolean;
  /** On a `field`: the member's type as the extractor's checker resolves it,
   *  where that is another text than `typeRef.name`, which stays as every
   *  baseline holds it (`ApiField.resolvedType`). The classifier compares two
   *  fields by it when both snapshots record the field's optionality, that
   *  is, when both were written since it existed; an older snapshot is
   *  compared by `typeRef.name`, as before. */
  resolvedType?: string;
  /** On a type symbol whose members the snapshot records (an interface, a
   *  model class, a type alias of an object type): the supertypes its
   *  declaration names, as written. `[]` when it names none. Absent on a type
   *  alias recorded by name only, on a class, on an enum, and in snapshots
   *  written before the key existed. */
  extends?: string[];
  /** On a type symbol whose members the snapshot records: whether a value of
   *  the type may carry members no `field` symbol lists (an index signature,
   *  a call or a construct signature). `false` when the extractor looked and
   *  the fields are all there is. Absent when the extractor does not look,
   *  and in snapshots written before the key existed: nothing then says the
   *  fields are the whole type, and the differ does not take them for it. */
  hasUnlistedMembers?: boolean;
  /** Beside `hasUnlistedMembers: true`: what those members are, each as a
   *  text, in the order the type has them (`[key: string]: unknown`,
   *  `(attempt: number): void`). Absent when the extractor has no text for
   *  one of them or does not write the key: two declarations of the type are
   *  then not told alike. */
  unlistedMembers?: string[];
  /** On a type symbol: the names of the type parameters its declaration
   *  takes, in order. Absent when it takes none, when the extractor does not
   *  read them, and in snapshots written before the key existed. */
  typeParameters?: string[];
  /** On a type alias: the type text it stands for, as the extractor recorded
   *  it (`ApiTypeAlias.value`). Read to follow a parameter's type to the
   *  types it is built from; a change of it is not reported. Absent in
   *  snapshots written before the key existed. */
  aliasOf?: string;
  /** On a `field` and on a type symbol: the names its type texts use that the
   *  SDK declares itself and the snapshot does not record, each with what it
   *  stands for as a text, or `null` where the extractor has none
   *  (`LocalNames`). The texts are a field's `typeRef.name` and
   *  `resolvedType`, and a type's `extends`, `unlistedMembers` and `aliasOf`.
   *  Absent when they use no such name, when the extractor does not look,
   *  and in snapshots written before the key existed: a name neither
   *  snapshot declares is then taken for one type, as before. */
  localNames?: LocalNames;
  /** Relative path to the source file where this symbol is defined. */
  sourceFile?: string;
}

/** How a parameter is passed at the call site. */
export type CompatPassingStyle =
  | 'positional'
  | 'keyword'
  | 'named'
  | 'keyword_or_positional'
  | 'options_object'
  | 'builder';

/** A parameter on a callable or constructor symbol. */
export interface CompatParameter {
  publicName: string;
  /** On a parameter of a model's constructor: the name of the `field`
   *  symbol of the parameter below the model, when that is not `publicName`
   *  (`ApiParam.wireName`). The differ finds the field of a parameter by it.
   *  Absent when the field has the name of the parameter, and in snapshots
   *  written before a model's constructor carried parameters. */
  wireName?: string;
  position: number;
  required: boolean;
  nullable: boolean;
  hasDefault: boolean;
  passing: CompatPassingStyle;
  type: CompatTypeRef;
  sensitivity: ParameterSensitivity;
  /** As `CompatSymbol.localNames`, for `type.name`: a type parameter in scope
   *  where the parameter is declared (the callable's, its class's), a
   *  declaration the SDK does not export. */
  localNames?: LocalNames;
}

/** Which aspects of this parameter are part of the public API contract. */
export interface ParameterSensitivity {
  order: boolean;
  publicName: boolean;
  requiredness: boolean;
  type: boolean;
}

/** A type reference — either a named type or an inline description. */
export interface CompatTypeRef {
  name: string;
  nullable?: boolean;
  array?: boolean;
  generic?: string[];
}

// ---------------------------------------------------------------------------
// Bridge: ApiSurface → CompatSnapshot
// ---------------------------------------------------------------------------

import type { ApiSurface, ApiField, ApiParam, LocalNames } from './types.js';
import { getDefaultPolicy } from './policy.js';
import { COMPAT_SCHEMA_VERSION } from './schema.js';
import { identifiersIn } from './type-names.js';

/**
 * Convert a legacy ApiSurface to a CompatSnapshot.
 *
 * This bridge allows existing extractors (which produce ApiSurface) to feed
 * into the new classified diff engine without requiring immediate migration.
 *
 * It keeps what the surface states about each type: a field's optionality
 * (`optional`), an interface's or a model class's supertypes (`extends`),
 * whether its fields are all a value may carry (`hasUnlistedMembers`) and
 * what else it may (`unlistedMembers`), the type parameters a declaration
 * takes (`typeParameters`), a type alias's value (`aliasOf`), the names a
 * type text uses that the surface does not record (`localNames`) and, where
 * the extractor resolved them, the alias's members as `field` symbols under
 * it, as an interface's are.
 *
 * It also keeps the constructor of a model where the surface records it
 * (`ApiInterface.constructorParams`): a `constructor` symbol below the model
 * with the parameters in declaration order, each with its `position` and
 * `required`, as the constructor of a class has them.
 */
export function apiSurfaceToSnapshot(surface: ApiSurface): CompatSnapshot {
  const language = (surface.language || 'node') as LanguageId;
  const symbols: CompatSymbol[] = [];

  // Convert classes → service_accessor symbols + callable/constructor children
  for (const [className, cls] of Object.entries(surface.classes)) {
    symbols.push({
      id: `class:${className}`,
      kind: 'service_accessor',
      fqName: className,
      displayName: className,
      visibility: 'public',
      stability: cls.deprecationMessage ? 'deprecated' : 'stable',
      sourceKind: 'generated_service_wrapper',
      ...(cls.sourceFile ? { sourceFile: cls.sourceFile } : {}),
    });

    // Constructor
    if (cls.constructorParams.length > 0) {
      symbols.push({
        id: `ctor:${className}`,
        kind: 'constructor',
        fqName: `${className}.constructor`,
        ownerFqName: className,
        displayName: `new ${className}`,
        visibility: 'public',
        stability: 'stable',
        sourceKind: 'generated_resource_constructor',
        parameters: cls.constructorParams.map((p, i) => apiParamToCompatParam(p, i, language)),
        ...(cls.sourceFile ? { sourceFile: cls.sourceFile } : {}),
      });
    }

    // Methods
    for (const [methodName, overloads] of Object.entries(cls.methods)) {
      for (let oi = 0; oi < overloads.length; oi++) {
        const method = overloads[oi];
        const suffix = overloads.length > 1 ? `#${oi}` : '';
        symbols.push({
          id: `method:${className}.${methodName}${suffix}`,
          kind: 'callable',
          fqName: `${className}.${methodName}`,
          ownerFqName: className,
          displayName: `${className}.${methodName}`,
          visibility: 'public',
          stability: 'stable',
          sourceKind: 'generated_service_wrapper',
          parameters: method.params.map((p, i) => apiParamToCompatParam(p, i, language)),
          returns: { name: method.returnType },
          ...(method.isStatic !== undefined ? { isStatic: method.isStatic } : {}),
          ...(cls.sourceFile ? { sourceFile: cls.sourceFile } : {}),
        });
      }
    }

    // Properties
    for (const [propName, prop] of Object.entries(cls.properties)) {
      symbols.push({
        id: `prop:${className}.${propName}`,
        kind: 'property',
        fqName: `${className}.${propName}`,
        ownerFqName: className,
        displayName: `${className}.${propName}`,
        visibility: 'public',
        stability: 'stable',
        sourceKind: 'generated_service_wrapper',
        typeRef: { name: prop.type },
        ...(cls.sourceFile ? { sourceFile: cls.sourceFile } : {}),
      });
    }
  }

  // Convert interfaces → field symbols
  for (const [ifaceName, iface] of Object.entries(surface.interfaces)) {
    symbols.push({
      id: `iface:${ifaceName}`,
      kind: 'alias',
      fqName: ifaceName,
      displayName: ifaceName,
      visibility: 'public',
      stability: 'stable',
      sourceKind: 'generated_resource_constructor',
      ...supertypesEntry(iface.extends),
      ...unlistedMembersEntry(iface.hasUnlistedMembers, iface.unlistedMembers),
      ...typeParametersEntry(iface.typeParameters),
      ...localNamesEntry(iface.localNames, iface.extends, iface.unlistedMembers),
      ...(iface.sourceFile ? { sourceFile: iface.sourceFile } : {}),
    });

    for (const [fieldName, field] of Object.entries(iface.fields)) {
      symbols.push(fieldSymbol(ifaceName, fieldName, field, iface.sourceFile, iface.fieldOptionalityUnknown !== true));
    }

    // The constructor: with its parameters where the surface records them
    // (`constructorParams`), as the constructor of a class has them, and
    // without parameters for an interface that only says it has a
    // constructor of its own. A model with an empty list gets the symbol
    // too, so that the first required parameter is a change of it.
    const constructorParams = wholeConstructor(iface.constructorParams);
    if (constructorParams || iface.hasCustomConstructor) {
      symbols.push({
        id: `ctor:${ifaceName}`,
        kind: 'constructor',
        fqName: `${ifaceName}.constructor`,
        ownerFqName: ifaceName,
        displayName: `new ${ifaceName}`,
        visibility: 'public',
        stability: 'stable',
        sourceKind: 'generated_resource_constructor',
        ...(constructorParams
          ? { parameters: constructorParams.map((p, i) => apiParamToCompatParam(p, i, language)) }
          : {}),
        ...(iface.sourceFile ? { sourceFile: iface.sourceFile } : {}),
      });
    }
  }

  // Convert type aliases. An alias of an object type carries its members as
  // field symbols, as an interface does; any other alias is recorded by name,
  // with the text it stands for.
  for (const [aliasName, alias] of Object.entries(surface.typeAliases)) {
    const members = aliasMembers(alias.fields);
    symbols.push({
      id: `alias:${aliasName}`,
      kind: 'alias',
      fqName: aliasName,
      displayName: aliasName,
      visibility: 'public',
      stability: 'stable',
      sourceKind: 'generated_resource_constructor',
      ...(members ? supertypesEntry(alias.extends) : {}),
      ...(members ? unlistedMembersEntry(alias.hasUnlistedMembers, alias.unlistedMembers) : {}),
      ...typeParametersEntry(alias.typeParameters),
      ...(typeof alias.value === 'string' ? { aliasOf: alias.value } : {}),
      ...localNamesEntry(alias.localNames, alias.value, alias.extends, alias.unlistedMembers),
      ...(alias.sourceFile ? { sourceFile: alias.sourceFile } : {}),
    });

    for (const [fieldName, field] of Object.entries(members ?? {})) {
      symbols.push(fieldSymbol(aliasName, fieldName, field, alias.sourceFile, true));
    }
  }

  // Convert enums
  for (const [enumName, enumDef] of Object.entries(surface.enums)) {
    symbols.push({
      id: `enum:${enumName}`,
      kind: 'enum',
      fqName: enumName,
      displayName: enumName,
      visibility: 'public',
      stability: 'stable',
      sourceKind: 'generated_enum',
      ...(enumDef.sourceFile ? { sourceFile: enumDef.sourceFile } : {}),
    });

    for (const [memberName, memberValue] of Object.entries(enumDef.members)) {
      symbols.push({
        id: `enum_member:${enumName}.${memberName}`,
        kind: 'enum_member',
        fqName: `${enumName}.${memberName}`,
        ownerFqName: enumName,
        displayName: `${enumName}.${memberName}`,
        visibility: 'public',
        stability: 'stable',
        sourceKind: 'generated_enum',
        value: memberValue,
        ...(enumDef.sourceFile ? { sourceFile: enumDef.sourceFile } : {}),
      });
    }
  }

  return {
    schemaVersion: COMPAT_SCHEMA_VERSION,
    source: { extractedAt: surface.extractedAt, language },
    policies: getDefaultPolicy(language),
    symbols,
  };
}

/**
 * A member of an interface, a model class or an object-type alias. `optional`
 * is written as the surface states it, and left out where the surface states
 * a placeholder (`optionalityKnown` false) or nothing a snapshot can carry.
 */
function fieldSymbol(
  ownerName: string,
  fieldName: string,
  field: ApiField,
  sourceFile: string | undefined,
  optionalityKnown: boolean,
): CompatSymbol {
  return {
    id: `field:${ownerName}.${fieldName}`,
    kind: 'field',
    fqName: `${ownerName}.${fieldName}`,
    ownerFqName: ownerName,
    displayName: `${ownerName}.${fieldName}`,
    visibility: 'public',
    stability: 'stable',
    sourceKind: 'generated_resource_constructor',
    typeRef: { name: field.type },
    ...(optionalityKnown && typeof field.optional === 'boolean' ? { optional: field.optional } : {}),
    ...(typeof field.resolvedType === 'string' ? { resolvedType: field.resolvedType } : {}),
    ...localNamesEntry(field.localNames, field.type, field.resolvedType),
    ...(sourceFile ? { sourceFile } : {}),
  };
}

/** The `extends` key of a type whose members are recorded: the supertypes the
 *  surface names, `[]` when it names none (a surface from a hand-built or
 *  older file may lack the list). */
function supertypesEntry(supertypes: unknown): { extends: string[] } {
  return {
    extends: Array.isArray(supertypes) ? supertypes.filter((name): name is string => typeof name === 'string') : [],
  };
}

/** The `hasUnlistedMembers` key of a type whose members are recorded, as the
 *  surface states it, and beside a `true` the texts of those members where
 *  it states them (`unlistedMembers`); no key where the surface states
 *  nothing (every extractor that does not look, every surface file written
 *  before). */
function unlistedMembersEntry(
  stated: unknown,
  texts: unknown,
): { hasUnlistedMembers?: boolean; unlistedMembers?: string[] } {
  if (typeof stated !== 'boolean') return {};
  return { hasUnlistedMembers: stated, ...(stated && isTextList(texts) ? { unlistedMembers: texts } : {}) };
}

/** The `typeParameters` key of a type that takes some, as the surface names
 *  them; no key for a type that takes none or a surface that does not say. */
function typeParametersEntry(names: unknown): { typeParameters?: string[] } {
  return isTextList(names) && names.length > 0 ? { typeParameters: names } : {};
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((text) => typeof text === 'string');
}

/**
 * The `localNames` key of whatever carries type texts, as the surface states
 * it: each name with its text, or with `null` where the surface has none,
 * an empty one or anything else for it. No key where the surface lists no
 * name, as every extractor that does not look and every surface file written
 * before.
 *
 * A surface that holds something else than a list under the key says the
 * texts use such names and not which. Every word they write (`identifiersIn`)
 * is then listed with no text, which is how the differ reads the same value
 * in a snapshot: nothing the texts name is known to be one type in two of
 * them.
 */
function localNamesEntry(stated: unknown, ...texts: unknown[]): { localNames?: LocalNames } {
  if (stated === undefined) return {};
  const isList = typeof stated === 'object' && stated !== null && !Array.isArray(stated);
  const names: (readonly [string, string | null])[] = isList
    ? Object.entries(stated).map(([name, text]) => [name, typeof text === 'string' && text !== '' ? text : null])
    : texts
        .flat()
        .filter((text): text is string => typeof text === 'string')
        .flatMap(identifiersIn)
        .map((name) => [name, null]);
  return names.length > 0 ? { localNames: Object.fromEntries(names) } : {};
}

/** The members a surface records for a type alias; undefined when it records
 *  none (every extractor but one that resolves an alias's shape, every
 *  surface file written before aliases carried members) or something that is
 *  not a typed field per member, which is read as no record at all. */
function aliasMembers(fields: unknown): Record<string, ApiField> | undefined {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return undefined;
  const isField = (value: unknown): boolean =>
    typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
  return Object.values(fields).every(isField) ? (fields as Record<string, ApiField>) : undefined;
}

/**
 * The constructor of a model as the surface records it
 * (`ApiInterface.constructorParams`), or undefined when it records none.
 *
 * The list is the whole constructor or it is absent, so it is read the same
 * way: one entry that is not a parameter (a name, a type text and an
 * `optional` that is `true` or `false`) makes the list no record at all. A
 * list with a gap would report each parameter after the gap as moved.
 */
function wholeConstructor(params: unknown): ApiParam[] | undefined {
  if (!Array.isArray(params)) return undefined;
  const isParam = (value: unknown): boolean =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Partial<ApiParam>).name === 'string' &&
    typeof (value as Partial<ApiParam>).type === 'string' &&
    typeof (value as Partial<ApiParam>).optional === 'boolean';
  // `Array.from` reads an empty slot of a sparse list as `undefined`, which
  // is no parameter. `every` on the list itself does not visit the slot.
  return Array.from(params).every(isParam) ? (params as ApiParam[]) : undefined;
}

/** Convert a legacy ApiParam to a CompatParameter. */
function apiParamToCompatParam(param: ApiParam, position: number, language: LanguageId): CompatParameter {
  const policy = getDefaultPolicy(language);
  const passing = param.passingStyle ?? inferPassingStyle(language);
  return {
    publicName: param.name,
    ...(typeof param.wireName === 'string' && param.wireName !== '' ? { wireName: param.wireName } : {}),
    position,
    required: !param.optional,
    nullable: false,
    hasDefault: param.optional,
    passing,
    type: { name: param.type },
    sensitivity: {
      // Method-call order matters only when callers pass positionally. keyword
      // (Ruby/Python/Elixir) and options_object (Node) hide position entirely;
      // named (PHP/Kotlin/C#) is handled as soft-risk in classify.
      order: passing === 'positional',
      publicName: policy.methodParameterNamesArePublicApi,
      requiredness: true,
      type: true,
    },
    ...localNamesEntry(param.localNames, param.type),
  };
}

/** Infer the default parameter passing style for a language. */
function inferPassingStyle(language: LanguageId): CompatPassingStyle {
  switch (language) {
    case 'python':
    case 'ruby':
    case 'elixir':
      return 'keyword';
    case 'php':
    case 'kotlin':
    case 'dotnet':
      return 'named';
    case 'node':
      return 'options_object';
    // Swift argument labels are mandatory at the call site and fixed in
    // declaration order, so parameters behave like labeled positional args.
    case 'ios':
    default:
      return 'positional';
  }
}
