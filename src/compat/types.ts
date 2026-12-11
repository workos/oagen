export interface ApiSurface {
  language: string;
  extractedFrom: string;
  extractedAt: string;
  classes: Record<string, ApiClass>;
  interfaces: Record<string, ApiInterface>;
  typeAliases: Record<string, ApiTypeAlias>;
  enums: Record<string, ApiEnum>;
  exports: Record<string, string[]>;
}

export interface ApiClass {
  name: string;
  sourceFile?: string;
  methods: Record<string, ApiMethod[]>;
  properties: Record<string, ApiProperty>;
  constructorParams: ApiParam[];
  /** Present when the class JSDoc carries `@deprecated`.  Emitters use this
   *  to propagate deprecation to the service property on the client class
   *  so IDEs surface the strikethrough at the access site, not just when
   *  users instantiate the class directly. */
  deprecationMessage?: string;
}

export interface ApiMethod {
  name: string;
  params: ApiParam[];
  returnType: string;
  async: boolean;
  /** Whether this is a static/type-level method. Absent when the extractor
   *  does not capture staticness; the differ only compares it when both
   *  sides define it. */
  isStatic?: boolean;
}

export interface ApiParam {
  name: string;
  type: string;
  optional: boolean;
  /** Per-parameter passing style, populated by extractors.
   *  When absent, the bridge infers from language defaults. */
  passingStyle?: import('./ir.js').CompatPassingStyle;
  /** On a parameter of `ApiInterface.constructorParams`: the key of `fields`
   *  that holds the field of the parameter, when that key is not `name`. The
   *  Kotlin extractor keys `fields` by the `@JsonProperty` name, so the
   *  parameter `ownerId` of a property with the wire name `owner_id` has
   *  `wireName: 'owner_id'`. The compat differ finds the field of a
   *  parameter by it (see `fieldOfParameter` in `differ.ts`). Absent when
   *  the field has the name of the parameter, when `fields` does not hold
   *  the parameter, and from an extractor whose fields have the names of the
   *  parameters. */
  wireName?: string;
  /** The names `type` uses that the SDK declares itself and the surface does
   *  not record (`LocalNames`): a type parameter in scope where the parameter
   *  is declared, a declaration the entry point does not export. Absent when
   *  the text uses none, and from an extractor that does not look. */
  localNames?: LocalNames;
}

/**
 * The names a type text uses that are the SDK's own and that the surface
 * does not record under that name, each with what it stands for as a text:
 *
 *  - a type parameter in scope where the text is written, by the list that
 *    declares it (`"<T extends string>"`, `"class <T extends string>"` for a
 *    class's), since its constraint, its default and its place in the list
 *    are all a caller depends on;
 *  - a declaration the entry point does not export, by the declaration
 *    (`"interface Filter {\n    species: string;\n}"`).
 *
 * `null` where the extractor has no text that says all of it: a class, a
 * namespace, a function, an import under another name. A text may use more
 * names in turn, and each of those the surface does not record is listed
 * beside it, so the list is closed.
 *
 * A type text is all a surface holds of a type it does not record, and one
 * name may stand for another declaration in the next release. The compat
 * differ takes a listed name for one type in two snapshots only when both
 * list it with the same text; a name with `null`, or listed in one snapshot
 * alone, is not one type. A name that is not listed and not declared is a
 * global or another package's, and is taken for one type as before.
 */
export type LocalNames = Record<string, string | null>;

export interface ApiProperty {
  name: string;
  type: string;
  readonly: boolean;
}

export interface ApiInterface {
  name: string;
  sourceFile?: string;
  fields: Record<string, ApiField>;
  /** The supertypes the declaration names, as written: an interface's
   *  `extends`, a model class's base. Empty when it names none, and when the
   *  extractor does not read them. */
  extends: string[];
  /** True if the resource class defines its own constructFromResponse (not inherited). */
  hasCustomConstructor?: boolean;
  /** The parameters of the public constructor that takes the fields of the
   *  type, in declaration order: the primary constructor of a Kotlin data
   *  class, the `__init__` of a Python dataclass, the memberwise `init` of a
   *  Swift struct, the `__construct` of a PHP class. `fields` does not hold
   *  that order. It is a record, most extractors sort its keys, and a key
   *  can be the wire name of a field. The list has two readers. An emitter
   *  reads it to keep the position of each parameter across regenerations,
   *  so that a positional call keeps its meaning. The compat snapshot keeps
   *  it as the parameters of a `constructor` symbol below the type
   *  (`apiSurfaceToSnapshot`), and `compat-diff` reports a parameter that
   *  was added, removed, renamed, moved or made required.
   *
   *  `name` is the name a caller writes for the argument, without escape
   *  characters: `in` for the Kotlin parameter `` `in` ``. `optional` is true
   *  when the parameter has a default value, so a caller can leave it out. A
   *  nullable parameter without a default is not optional, and neither is a
   *  parameter with a value that the language does not use as a default
   *  (Python's `field(repr=False)`, a PHP default before a required
   *  parameter). `type` is the text of the type on one line, also for a
   *  type that the source has on more than one. A quoted string in the type
   *  keeps its line breaks, and a type with a comment in it keeps its lines.
   *
   *  The list is the whole constructor, or the key is absent. A reader takes
   *  a parameter that the list does not have for a new one and puts it after
   *  the others, so a list with a gap moves a shipped parameter. An extractor
   *  leaves the key out when it cannot read each parameter, when the type has
   *  no such constructor, and when it does not look. For `compat-diff`, an
   *  absent key says that the constructor is not known. It compares the
   *  constructor of a type only when the two snapshots record it. */
  constructorParams?: ApiParam[];
  /** True when the extractor cannot tell which of the fields may be left out
   *  and writes `optional: false` on each as a placeholder (a PHP class's
   *  declared properties, the keys of a Python class that extends a
   *  different `TypedDict` class, the keys of a `TypedDict` whose `total` is
   *  not a literal). The compat snapshot then records no optionality for
   *  these fields, so none of them is ever reported as newly required.
   *  Absent when `optional` is as the SDK declares it. That is so for each
   *  other `TypedDict`: the extractor reads `NotRequired[...]`,
   *  `Required[...]` and `total=False`. */
  fieldOptionalityUnknown?: true;
  /** Whether a value of the type may carry members `fields` does not list:
   *  an index signature (`[key: string]: unknown`), a call or a construct
   *  signature. `false` when the extractor looked and `fields` is all there
   *  is. Absent when the extractor does not look, which leaves it open: the
   *  compat differ then does not take the fields for the whole type. */
  hasUnlistedMembers?: boolean;
  /** What those members are, each as a text, in the order the type has
   *  them: `[key: string]: unknown`, `(attempt: number): void`,
   *  `new (name: string): Pet`. Written beside `hasUnlistedMembers: true`
   *  when the texts say every one of them, so that two declarations of the
   *  type can be told alike. Absent when one has no text here, and then they
   *  cannot. */
  unlistedMembers?: string[];
  /** The names of the type parameters the declaration takes, in order
   *  (`['T', 'Cursor']` for `Page<T, Cursor = string>`). Absent when it takes
   *  none, and when the extractor does not read them. */
  typeParameters?: string[];
  /** As `ApiParam.localNames`, for the entries of `extends` and the texts of
   *  `unlistedMembers`. The declaration's own type parameters are not listed:
   *  `typeParameters` names them. */
  localNames?: LocalNames;
}

export interface ApiField {
  name: string;
  type: string;
  /** Whether a caller that builds the value may leave the field out. */
  optional: boolean;
  /** The member's type as the language's checker resolves it, where that is
   *  another text than `type`. A TypeScript interface's `type` is decided by
   *  the `?` of the member's property signature, as every baseline holds it:
   *  a member made optional by what the interface extends keeps a
   *  `| undefined` there, and `a?: string | undefined` loses its own under
   *  `exactOptionalPropertyTypes`. This is the text two such members are
   *  compared by once both snapshots carry it. Absent when the two are one
   *  text, and from an extractor with no checker to ask. */
  resolvedType?: string;
  /** As `ApiParam.localNames`, for `type` and `resolvedType`. */
  localNames?: LocalNames;
}

export interface ApiTypeAlias {
  name: string;
  sourceFile?: string;
  value: string;
  /** The members of an alias that names an object shape of its own, as an
   *  interface's `fields` are: an object type (`{ name: string }`), what a
   *  mapped type comes to (`Omit<Pet, 'id'>`, `Partial<Options>`) and an
   *  intersection of object types (`Base & { name: string }`). Absent on
   *  every other alias (a union, a primitive, a function, another declared
   *  type under a second name) and from an extractor that does not resolve
   *  an alias's members. */
  fields?: Record<string, ApiField>;
  /** The types an intersection alias is written with, as an interface's
   *  `extends` are (`Base` for `Base & { name: string }`); empty for any
   *  other alias with `fields`. Present exactly when `fields` is. */
  extends?: string[];
  /** As `ApiInterface.hasUnlistedMembers`, for an alias with `fields`: what
   *  `Record<string, string>` comes to has an index signature and no field. */
  hasUnlistedMembers?: boolean;
  /** As `ApiInterface.unlistedMembers`, for an alias with `fields`. */
  unlistedMembers?: string[];
  /** As `ApiInterface.typeParameters`, for any alias. */
  typeParameters?: string[];
  /** As `ApiInterface.localNames`, for `value`, the entries of `extends` and
   *  the texts of `unlistedMembers`. */
  localNames?: LocalNames;
}

export interface ApiEnum {
  name: string;
  sourceFile?: string;
  members: Record<string, string | number>;
}

export interface LanguageHints {
  /** Strip nullable wrapper, return inner type. null if not nullable.
   *  Node: "string | null" → "string"
   *  Go: "*Organization" → "Organization"
   *  Python: "Optional[str]" → "str" */
  stripNullable(type: string): string | null;

  /** True if a and b differ only by nullability. */
  isNullableOnlyDifference(a: string, b: string): boolean;

  /** True if a and b are union types with same members in different order.
   *  The surface differ asks it for a field's type and for a type alias's
   *  value, and then counts the field or the alias as preserved. It does not
   *  ask it for a method's parameters or return type, nor for a class's
   *  property: those are compared by their texts. The Python hint answers
   *  with the classifier's canonical text (`canonicalizePythonType`), so it
   *  is true for every two texts the classifier reads as one type. */
  isUnionReorder(a: string, b: string): boolean;

  /** True if type is a generic type parameter the extractor can't resolve. */
  isGenericTypeParam(type: string): boolean;

  /** True if type is an extraction artifact (extractor couldn't resolve).
   *  Node: "any"; Python: "Any"; Go: "interface{}" */
  isExtractionArtifact(type: string): boolean;

  /** Whether a missing type alias should be tolerated when the candidate
   *  has the same name as an interface or class (TS allows this). */
  tolerateCategoryMismatch: boolean;

  /** Extract innermost meaningful type name from a return type string.
   *  Node: "Promise<AutoPaginatable<Organization>>" → "Organization" */
  extractReturnTypeName(returnType: string): string | null;

  /** Extract meaningful type name from a param type string. null for primitives. */
  extractParamTypeName(paramType: string): string | null;

  /** True if sdkResourceProperty maps to className.
   *  Node: camelCase ("organizations" → "Organizations")
   *  Ruby: snake_case ("organizations" → "Organizations") */
  propertyMatchesClass(propertyName: string, className: string): boolean;

  /** Additional names derived from a model name by this language's emitter.
   *  Node: ["FooResponse", "SerializedFoo"]
   *  Go: ["FooResponse"] */
  derivedModelNames(modelName: string): string[];

  /** True if two type strings are semantically equivalent even when
   *  structurally different — e.g., a named enum vs an inline union
   *  of its string literal values. The candidate surface is provided
   *  so the hint can look up enum definitions.
   *  Returns true to suppress the mismatch, false to report it. */
  isTypeEquivalent?(baselineType: string, candidateType: string, candidateSurface: ApiSurface): boolean;

  /** True if two method signatures should be considered equivalent despite
   *  structural differences. Called as a fallback when strict positional
   *  matching fails — e.g., when the baseline unpacks body fields into
   *  individual params while the candidate uses a dict/array payload.
   *  Returns true to suppress the mismatch. */
  isSignatureEquivalent?(baseline: ApiMethod, candidate: ApiMethod, candidateSurface: ApiSurface): boolean;

  /** Base class names that indicate a data model (→ ApiInterface).
   *  Python: ["BaseModel"]; PHP: ["BaseResource"].
   *  Extractors should provide these for their SDK. */
  modelBaseClasses?: string[];

  /** Base class names that indicate an exception class.
   *  Python: ["Exception", "BaseException"]; PHP: ["Exception"]. */
  exceptionBaseClasses?: string[];

  /** Type names for list/paginated resource wrappers (for return type unwrapping).
   *  The first type argument is extracted as the inner item type.
   *  e.g., ["ListResource"] causes `ListResource[Org, ...]` → `Org`. */
  listResourcePatterns?: string[];
}

export interface Extractor {
  language: string;
  extract(sdkPath: string): Promise<ApiSurface>;
  extractSnapshot(sdkPath: string): Promise<import('./ir.js').CompatSnapshot>;
  hints: LanguageHints;
}

export interface MethodOverlay {
  className: string;
  methodName: string;
  params: ApiParam[];
  returnType: string;
}

export interface OverlayLookup {
  /** HTTP method + path → existing method info */
  methodByOperation: Map<string, MethodOverlay>;
  /** Reverse map: "ClassName.methodName" → HTTP key for patchOverlay */
  httpKeyByMethod: Map<string, string>;
  /** IR interface name → existing interface name */
  interfaceByName: Map<string, string>;
  /** IR type alias name → existing type alias name */
  typeAliasByName: Map<string, string>;
  /** Barrel file path → symbols that must be exported */
  requiredExports: Map<string, Set<string>>;
  /**
   * IR model name → SDK interface name (auto-inferred from field structure).
   * `buildOverlayLookup` gives an SDK name to one model at most, and no model
   * gets the name of a second model or of an enum that the run writes.
   */
  modelNameByIR: Map<string, string>;
  /** IR symbol name → relative file path in the live SDK */
  fileBySymbol: Map<string, string>;
}

export type ViolationCategory = 'public-api' | 'signature' | 'export-structure' | 'behavioral' | 'staleness';
export type ViolationSeverity = 'breaking' | 'warning';

export interface Violation {
  category: ViolationCategory;
  severity: ViolationSeverity;
  symbolPath: string;
  baseline: string;
  candidate: string;
  message: string;
}

export interface Addition {
  symbolPath: string;
  symbolType: 'class' | 'method' | 'interface' | 'type-alias' | 'enum' | 'property';
}

export interface DiffResult {
  preservationScore: number;
  totalBaselineSymbols: number;
  preservedSymbols: number;
  violations: Violation[];
  additions: Addition[];
}
