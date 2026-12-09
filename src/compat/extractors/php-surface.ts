/**
 * PHP surface builder — transforms parsed PHP classes into an ApiSurface.
 *
 * Mapping:
 *   Class extending a resource base      → ApiInterface (fields from RESOURCE_ATTRIBUTES)
 *   Class with only constants             → ApiEnum (const values)
 *   Service class with public methods     → ApiClass
 *   Static utility class                  → ApiClass
 *   PHP interface declaration             → ApiInterface (methods as fields)
 *   Exception class                       → ApiClass
 */

import type {
  ApiClass,
  ApiMethod,
  ApiParam,
  ApiProperty,
  ApiInterface,
  ApiField,
  ApiEnum,
  LanguageHints,
} from '../types.js';
import type { PhpClass } from './php-parser.js';
import { sortRecord, ExportCollector, overloadsOf, ConstructorParamsByName, typeOnOneLine } from './shared.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Default resource base classes (empty — consumer provides via hints.modelBaseClasses). */
const DEFAULT_RESOURCE_BASES: string[] = [];

/** Default exception base classes. */
const DEFAULT_EXCEPTION_BASES = ['Exception', '\\Exception'];

/** Check if a class is a resource class (extends a known resource base and has attributes). */
function isResourceClass(cls: PhpClass, resourceBases: Set<string>): boolean {
  return !!cls.extends && resourceBases.has(cls.extends) && cls.resourceAttributes.length > 0;
}

/**
 * Check if a class is a "value object" — PHP 8 model class whose fields
 * live on the constructor as promoted properties (`public Type $field`).
 * This covers the common generated shape:
 * `readonly class Foo implements \JsonSerializable { use JsonSerializableTrait;
 * public function __construct(public Type $field, …) {} }`.
 * The parser collects promoted properties under
 * `cls.properties` so any class with at least one public promoted
 * property is a value object — the field set is its identity.
 *
 * Exception classes are explicitly excluded: an exception subclass that
 * happens to declare a public property (e.g. `BaseRequestException` with
 * a `$requestId` field) is still semantically an exception, not a model.
 * The `isExceptionClass` check is performed by the caller so this stays
 * a pure structural test.
 */
function isValueObjectClass(cls: PhpClass): boolean {
  if (cls.isInterface) return false;
  if (cls.constants.length > 0) return false; // enum-shaped, not a model
  return cls.properties.some((p) => p.visibility === 'public');
}

/** Check if a class is enum-like (only constants, no public methods). */
function isEnumClass(cls: PhpClass): boolean {
  if (cls.isInterface) return false;
  if (cls.constants.length === 0) return false;
  // Must have only constants — no public instance methods (excluding inherited)
  const publicMethods = cls.methods.filter((m) => m.visibility === 'public' && m.name !== '__construct');
  return publicMethods.length === 0 && cls.properties.length === 0 && !cls.extends;
}

/** Check if a class is an exception. */
function isExceptionClass(cls: PhpClass, exceptionBases: Set<string>): boolean {
  if (!cls.extends) return false;
  return exceptionBases.has(cls.extends);
}

/**
 * The parameters of the public `__construct` of a class, in declaration
 * order: each promoted property and each plain parameter. `optional` is true
 * for a parameter that a caller can leave out.
 *
 * A default value is not enough for that. PHP reads a parameter with a
 * default as required when a required parameter comes after it: a call
 * without it is an `ArgumentCountError`, also a call with named arguments.
 * So only a parameter with a default after the last required one is
 * optional.
 *
 * `fields` gives a part of this only. It has the public properties of the
 * class, so it leaves out a plain parameter and a promoted property that is
 * not public, and it has a property that the class body declares.
 *
 * There is no result when the class does not declare a public constructor
 * (it can inherit one, and the surface does not follow the base), and when
 * the parser did not read each parameter.
 */
function publicConstructor(cls: PhpClass): ApiParam[] | undefined {
  const constructors = cls.methods.filter((method) => method.name === '__construct');
  if (constructors.length !== 1) return undefined;
  const [constructor] = constructors;
  if (constructor.visibility !== 'public' || constructor.hasUnreadParams) return undefined;
  const lastRequired = constructor.params.map((param) => param.optional).lastIndexOf(false);
  return constructor.params.map((param, index) => ({
    name: param.name,
    type: typeOnOneLine(param.type),
    optional: param.optional && index > lastRequired,
    passingStyle: 'named' as const,
  }));
}

// ---------------------------------------------------------------------------
// Surface builder
// ---------------------------------------------------------------------------

export function buildSurface(
  allClasses: PhpClass[],
  hints?: LanguageHints,
): {
  classes: Record<string, ApiClass>;
  interfaces: Record<string, ApiInterface>;
  enums: Record<string, ApiEnum>;
  exports: Record<string, string[]>;
} {
  const resourceBases = new Set(hints?.modelBaseClasses ?? DEFAULT_RESOURCE_BASES);
  const exceptionBases = new Set(hints?.exceptionBaseClasses ?? DEFAULT_EXCEPTION_BASES);

  const classes: Record<string, ApiClass> = {};
  const interfaces: Record<string, ApiInterface> = {};
  const enums: Record<string, ApiEnum> = {};

  const collector = new ExportCollector();

  // A name that two classes of the SDK have (one in each of two namespaces)
  // is one record in the surface. The constructor of such a name is not
  // recorded (see `ConstructorParamsByName`).
  const declarationsByName = new Map<string, number>();
  for (const cls of allClasses) declarationsByName.set(cls.name, (declarationsByName.get(cls.name) ?? 0) + 1);
  const statedConstructors = new ConstructorParamsByName();

  for (const cls of allClasses) {
    if (cls.isInterface) {
      // PHP interface → ApiInterface
      const fields: Record<string, ApiField> = {};
      for (const method of cls.methods) {
        if (method.visibility !== 'public') continue;
        fields[method.name] = {
          name: method.name,
          type: method.returnType || 'mixed',
          optional: false,
        };
      }
      interfaces[cls.name] = {
        name: cls.name,
        sourceFile: cls.sourceFile,
        fields: sortRecord(fields),
        extends: [],
        // A method is not a field a caller supplies.
        fieldOptionalityUnknown: true,
      };
      collector.add(cls.sourceFile, cls.name);
    } else if (isResourceClass(cls, resourceBases)) {
      // Resource class → ApiInterface with fields from RESOURCE_ATTRIBUTES
      // Preserve the original field order (don't sort) — it determines toArray() output order
      const fields: Record<string, ApiField> = {};
      for (const attr of cls.resourceAttributes) {
        fields[attr] = {
          name: attr,
          type: 'mixed',
          optional: false,
        };
      }
      interfaces[cls.name] = {
        name: cls.name,
        sourceFile: cls.sourceFile,
        fields, // Intentionally NOT sorted — order matches RESOURCE_ATTRIBUTES
        extends: cls.extends ? [cls.extends] : [],
        ...(cls.hasCustomConstructor ? { hasCustomConstructor: true } : {}),
        // An attribute name says nothing about which attributes are required.
        fieldOptionalityUnknown: true,
      };
      collector.add(cls.sourceFile, cls.name);
    } else if (isValueObjectClass(cls) && !isExceptionClass(cls, exceptionBases)) {
      // PHP 8 value-object class (constructor-promoted properties) →
      // ApiInterface. The promoted properties are the public fields; the
      // class's `__construct` / `fromArray` / `toArray` helpers don't
      // contribute identity. Without this branch the class would fall through
      // to the service-class path below and lose its field info.
      const fields: Record<string, ApiField> = {};
      // A promoted property is a constructor parameter: one with a default
      // may be left out of `new Foo(...)`, one without must be passed. A
      // property declared in the class body says nothing about the
      // constructor, so a class with one has no known optionality at all.
      let optionalityKnown = true;
      for (const prop of cls.properties) {
        if (prop.visibility !== 'public') continue;
        if (prop.optional === undefined) optionalityKnown = false;
        fields[prop.name] = {
          name: prop.name,
          type: prop.type,
          optional: prop.optional ?? false,
        };
      }
      interfaces[cls.name] = {
        name: cls.name,
        sourceFile: cls.sourceFile,
        fields, // Intentionally NOT sorted — preserves declaration order.
        extends: cls.extends ? [cls.extends] : [],
        ...(optionalityKnown ? {} : { fieldOptionalityUnknown: true as const }),
      };
      statedConstructors.add(cls.name, declarationsByName.get(cls.name) === 1 ? publicConstructor(cls) : undefined);
      collector.add(cls.sourceFile, cls.name);
    } else if (isEnumClass(cls)) {
      // Enum-like class → ApiEnum
      const members: Record<string, string | number> = {};
      for (const constant of cls.constants) {
        members[constant.name] = constant.value;
      }
      enums[cls.name] = {
        name: cls.name,
        sourceFile: cls.sourceFile,
        members: sortRecord(members),
      };
      collector.add(cls.sourceFile, cls.name);
    } else {
      // Service class, static utility class, or exception → ApiClass
      const apiMethods: Record<string, ApiMethod[]> = {};
      const properties: Record<string, ApiProperty> = {};

      // Only include public methods
      for (const method of cls.methods) {
        if (method.visibility !== 'public') continue;

        const params: ApiParam[] = method.params.map((p) => ({
          name: p.name,
          type: p.type,
          optional: p.optional,
          passingStyle: 'named' as const,
        }));

        overloadsOf(apiMethods, method.name).push({
          name: method.name,
          params,
          returnType: method.returnType || 'mixed',
          async: false, // PHP is synchronous
        });
      }

      // Include public properties
      for (const prop of cls.properties) {
        if (prop.visibility !== 'public') continue;
        properties[prop.name] = {
          name: prop.name,
          type: prop.type,
          readonly: false,
        };
      }

      // Only add if there's something meaningful (methods or properties)
      if (
        Object.keys(apiMethods).length > 0 ||
        Object.keys(properties).length > 0 ||
        isExceptionClass(cls, exceptionBases)
      ) {
        classes[cls.name] = {
          name: cls.name,
          sourceFile: cls.sourceFile,
          methods: sortRecord(apiMethods),
          properties: sortRecord(properties),
          constructorParams: [],
        };
        collector.add(cls.sourceFile, cls.name);
      }
    }
  }

  statedConstructors.writeTo(interfaces);

  const exports = collector.toRecord();

  return {
    classes: sortRecord(classes),
    interfaces: sortRecord(interfaces),
    enums: sortRecord(enums),
    exports: sortRecord(exports),
  };
}
