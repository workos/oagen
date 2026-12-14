/**
 * Kotlin surface builder — transforms parsed Kotlin symbols into an ApiSurface.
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
import type { KotlinDataClass, KotlinClass, KotlinEnum, KotlinTypeAlias } from './kotlin-parser.js';
import { sortRecord, ExportCollector, overloadsOf, ConstructorParamsByName } from './shared.js';

// ---------------------------------------------------------------------------
// Surface builder
// ---------------------------------------------------------------------------

export function buildSurface(
  allDataClasses: KotlinDataClass[],
  allClasses: KotlinClass[],
  allEnums: KotlinEnum[],
  allTypeAliases: KotlinTypeAlias[],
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

  // Process data classes as interfaces (they represent data models)
  const statedConstructors = new ConstructorParamsByName();
  for (const dc of allDataClasses) {
    const fields: Record<string, ApiField> = {};
    for (const field of dc.fields) {
      const fieldName = field.jsonName || field.name;
      fields[fieldName] = {
        name: fieldName,
        type: field.type,
        optional: field.optional,
      };
    }
    interfaces[dc.name] = {
      name: dc.name,
      sourceFile: dc.sourceFile,
      fields: sortRecord(fields),
      extends: [],
    };
    // The primary constructor, in declaration order, under the names a
    // caller writes. `fields` has sorted keys, under the wire names, so it
    // cannot say which slot a positional argument binds to. A parameter
    // whose field has another key than its name says which key
    // (`ApiParam.wireName`): the compat differ finds the field of a
    // parameter by it. The key is the one that `fields` has, so a parameter
    // that `fields` does not hold has none.
    const fieldKeys = new Map(dc.fields.map((field) => [field.name, field.jsonName || field.name]));
    statedConstructors.add(
      dc.name,
      dc.constructorParams?.map((param) => {
        const fieldKey = fieldKeys.get(param.name);
        return {
          name: param.name,
          type: param.type,
          optional: param.hasDefault,
          passingStyle: 'named' as const,
          ...(fieldKey !== undefined && fieldKey !== param.name ? { wireName: fieldKey } : {}),
        };
      }),
    );
    collector.add(dc.sourceFile, dc.name);
  }
  statedConstructors.writeTo(interfaces);

  // Process classes (service classes with methods)
  for (const cls of allClasses) {
    const methods: Record<string, ApiMethod[]> = {};
    const properties: Record<string, ApiProperty> = {};

    for (const method of cls.methods) {
      const params: ApiParam[] = method.params.map((p) => ({
        name: p.name,
        type: p.type,
        optional: p.optional,
        passingStyle: 'named' as const,
      }));

      overloadsOf(methods, method.name).push({
        name: method.name,
        params,
        returnType: method.returnType,
        async: false,
      });
    }

    const constructorParams: ApiParam[] = cls.constructorParams.map((p) => ({
      name: p.name,
      type: p.type,
      optional: false,
      passingStyle: 'named' as const,
    }));

    classes[cls.name] = {
      name: cls.name,
      sourceFile: cls.sourceFile,
      methods: sortRecord(methods),
      properties: sortRecord(properties),
      constructorParams,
    };
    collector.add(cls.sourceFile, cls.name);
  }

  // Process enums
  for (const en of allEnums) {
    enums[en.name] = {
      name: en.name,
      sourceFile: en.sourceFile,
      members: sortRecord(en.members),
    };
    collector.add(en.sourceFile, en.name);
  }

  // Process type aliases
  for (const ta of allTypeAliases) {
    typeAliases[ta.name] = {
      name: ta.name,
      sourceFile: ta.sourceFile,
      value: ta.value,
    };
    collector.add(ta.sourceFile, ta.name);
  }

  const exports = collector.toRecord();

  return {
    classes: sortRecord(classes),
    interfaces: sortRecord(interfaces),
    typeAliases: sortRecord(typeAliases),
    enums: sortRecord(enums),
    exports: sortRecord(exports),
  };
}
