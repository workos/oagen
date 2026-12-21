import type { ApiSpec, Field, Model, TypeRef } from './types.js';
import { collectModelRefs, collectModelTypeRefs } from './types.js';
import { configError } from './operation-hints.js';

/**
 * The `fieldHints` of a config: IR model name, then the wire name of a
 * field, then the domain name of that field (`Field.domainName`).
 */
export type FieldHints = Record<string, Record<string, string>>;

/**
 * The models that the keys of a `fieldHints` map named when the parser
 * applied the map: each such key, with the wire names of the fields of its
 * model. `parseSpec` gives the record to `ParseOptions.onFieldHintTargets`.
 *
 * The record can hold a name that the spec does not hold: the name of an
 * error body before `collapseErrorBodies` folds it onto a shared model
 * (`GetPetError404`). The parser reads a hint for such a body, and the name
 * of the shared model then shows the domain name. Thus the key is not
 * unknown, and `validateFieldHints` reads the record to accept it.
 */
export type FieldHintTargets = Record<string, string[]>;

/**
 * Check each entry of `fieldHints`. Run once before the emitter runs, as
 * `validateModelHints` is: an entry that names no field stops the run with a
 * `ConfigError`. Without the check, a typing error in a key or in a field
 * name gets no message, because the parser reads such an entry for no field.
 *
 * - A key must name a model of `models`, or a model of `targets`.
 * - Each name below a key must be the wire name of a field of that model.
 *
 * `models` holds the models that a key can name (`hintableModels`): each
 * model of the full spec, and each copy that a public-client run makes with
 * the config of the run. Thus a hint for a model that the run does not
 * write stays valid, and a hint can name a copy
 * (`applyFieldHintsToCopies`). A full run accepts the key of a copy too,
 * and does nothing with it: each name below the key must be a field of the
 * copy, as in a public-client run. The name of a copy that the config does
 * not make is an unknown model.
 *
 * `targets` is the record that the parser gives for the same `fieldHints`
 * (`FieldHintTargets`). Without it, a key that names an error body that the
 * parser folded is an unknown model.
 *
 * The check reads the names only. A value that is not a string with one
 * character or more gives the field no domain name, as before.
 */
export function validateFieldHints(models: readonly Model[], hints: FieldHints, targets: FieldHintTargets = {}): void {
  const byName = new Map(models.map((m) => [m.name, m]));
  for (const [modelName, fields] of Object.entries(hints)) {
    const model = byName.get(modelName);
    const read = Object.hasOwn(targets, modelName) ? targets[modelName] : undefined;
    if (!model && !read) {
      throw configError(
        `fieldHints: unknown model "${modelName}". Hint keys must match an IR model name (post-cleanSchemaName/schemaNameTransform).`,
      );
    }
    if (typeof fields !== 'object' || fields === null) continue;
    const known = [...new Set([...(read ?? []), ...(model?.fields ?? []).map((f) => f.name)])];
    for (const fieldName of Object.keys(fields)) {
      if (known.includes(fieldName)) continue;
      throw configError(
        `fieldHints: unknown field "${fieldName}" for model "${modelName}". ` +
          `Field keys must match the wire name of a field of the model. ` +
          (known.length > 0
            ? `The model "${modelName}" has the fields: ${known.join(', ')}.`
            : `The model "${modelName}" has no field.`),
      );
    }
  }
}

/**
 * The models that `emittedSpec` holds and `fullSpec` does not, by name.
 * `emittedSpec` is the spec that the emitter gets. In a public-client run
 * these models are the copies that the narrow step made
 * (`<Name>PublicClient`, `<Name>PublicClientAllVariants`,
 * `<Name>PublicClientFor<A>And<B>`). A run with no narrow step has none.
 */
export function modelsAddedTo(fullSpec: ApiSpec, emittedSpec: ApiSpec): Model[] {
  if (emittedSpec === fullSpec) return [];
  const inFullSpec = new Set(fullSpec.models.map((m) => m.name));
  return emittedSpec.models.filter((m) => !inFullSpec.has(m.name));
}

/**
 * `emittedSpec` with the domain names that `fieldHints` gives the copies of
 * a public-client run (`modelsAddedTo`). The result is `emittedSpec` itself
 * when no entry changes a copy.
 *
 * The parser applies `fieldHints` before a copy exists, so a copy has the
 * domain names of the model that it copies. A key with the name of a copy
 * gives the copy names of its own:
 * `{ CodeGrantPublicClient: { grant_type: 'kind' } }`. The rule for one
 * entry is the rule of the parser: a value that is not empty becomes the
 * `domainName` of the field with that wire name. Without a key of its own,
 * a copy keeps the names of the model that it copies.
 *
 * A new domain name can end a base relation, as it does for a model of the
 * document (`settleBases` in the parser): a field that the SDK shows with
 * another name than the base does is another field. Thus a model drops a
 * base when one of its fields and the field of that name in the base have
 * different domain names, and this step changed one of the two. The fields
 * that the base gave the model (`inheritedFrom`) then become the fields of
 * the model itself. For example, `CodeGrantPublicClient` extends
 * `BaseGrantPublicClient` and takes `grant_type` from it. The entry above
 * gives `CodeGrantPublicClient` no base and a field `grant_type` of its own
 * with the name `kind`. An entry for `BaseGrantPublicClient` gives the same
 * result for the base relation: `CodeGrantPublicClient` keeps the field
 * without the new name, and drops the base.
 *
 * The two fields are different fields too when their types name two models
 * and a new domain name makes those models differ (`newNameParts`). The
 * parser gives an inline object below a field a model for each model that
 * has the field: `BaseGrantMeta` and `CodeGrantMeta`. A run can copy the
 * two. An entry for `CodeGrantMetaPublicClient` only then gives
 * `CodeGrantPublicClient.meta` another type than the field of its base has,
 * and `CodeGrantPublicClient` drops the base. If not, an emitter that takes
 * `meta` from the base loses the new name.
 *
 * A base that is a union is read through the fields of its variants too.
 * The step drops such a base when a field of one variant has another domain
 * name. The parser can keep a union base when a second variant has the same
 * name. A base that the step drops with no need costs an emitter nothing,
 * and a base that it keeps in error gives an SDK that does not compile.
 *
 * The function does not check the entries (`validateFieldHints` does). An
 * entry that names no copy, or no field of a copy, changes nothing here.
 */
export function applyFieldHintsToCopies(fullSpec: ApiSpec, emittedSpec: ApiSpec, hints: FieldHints): ApiSpec {
  const copies = new Set(modelsAddedTo(fullSpec, emittedSpec));
  if (copies.size === 0) return emittedSpec;
  // The fields that got a new domain name here. Each is a new object: a copy
  // can share a field object with the model that it copies.
  const renamed = new Set<Field>();
  const models = emittedSpec.models.map((model) => {
    const entries = copies.has(model) && Object.hasOwn(hints, model.name) ? hints[model.name] : undefined;
    if (typeof entries !== 'object' || entries === null) return model;
    const fields = model.fields.map((field) => {
      const domainName = Object.hasOwn(entries, field.name) ? entries[field.name] : undefined;
      if (!domainName || domainName === field.domainName) return field;
      const next: Field = { ...field, domainName };
      renamed.add(next);
      return next;
    });
    return fields.some((field) => renamed.has(field)) ? { ...model, fields } : model;
  });
  if (renamed.size === 0) return emittedSpec;
  return { ...emittedSpec, models: dropBasesWithOtherDomainNames(models, renamed) };
}

/**
 * Each model of `models` without the bases that a new domain name ended.
 * `renamed` holds the fields that got a new domain name. A model drops a
 * base when a field of the model and a field of that name that the base is
 * read through (`fieldsReadThrough`) are different fields after the step
 * (`newNameParts`). Each base is decided on the models as they are before a
 * base is dropped, so the order of the models has no effect.
 */
function dropBasesWithOtherDomainNames(models: Model[], renamed: ReadonlySet<Field>): Model[] {
  const byName = new Map(models.map((m) => [m.name, m]));
  const parts = newNameParts(byName, renamed);
  return models.map((model) => {
    if (!model.bases) return model;
    const own = new Map<string, Field>();
    for (const field of model.fields) if (!own.has(field.name)) own.set(field.name, field);
    const dropped = new Set<string>();
    for (const base of model.bases) {
      const target = base.kind === 'model' ? byName.get(base.name) : undefined;
      if (!target) continue;
      const ended = fieldsReadThrough(target, byName).some((field) => {
        const mine = own.get(field.name);
        return mine !== undefined && parts(mine, field);
      });
      if (ended) dropped.add(target.name);
    }
    if (dropped.size === 0) return model;
    const next: Model = {
      ...model,
      fields: model.fields.map((field) => {
        if (field.inheritedFrom?.kind !== 'model' || !dropped.has(field.inheritedFrom.name)) return field;
        const { inheritedFrom: _base, ...rest } = field;
        return rest;
      }),
      bases: model.bases.filter((base) => !(base.kind === 'model' && dropped.has(base.name))),
    };
    if (next.bases?.length === 0) delete next.bases;
    return next;
  });
}

/**
 * The test for two fields of one name, of a model and of its base: whether
 * a new domain name makes them different fields. `renamed` holds the fields
 * that got a new domain name. The test reads a new name only, because
 * before the step each such pair was one field for the parser.
 *
 * - The two have different domain names, and one of them is in `renamed`.
 * - Their types name two models at one place, and those two models have a
 *   pair of fields that the test parts. The walk pairs the fields of the
 *   two models by name and their variants by position, as `settleBases`
 *   compares two inline models. One model at one place is the same model on
 *   the two sides, so a new name in it parts nothing.
 * - Their types have two forms that the walk cannot pair: a model declares
 *   a field of its base again with one model where the base has a union.
 *   A new name in a model that one of the two types reaches then parts
 *   them. This is more than the parser needs, and a base that is dropped
 *   with no need costs an emitter nothing.
 */
function newNameParts(
  byName: ReadonlyMap<string, Model>,
  renamed: ReadonlySet<Field>,
): (a: Field, b: Field) => boolean {
  // The pairs of models that one walk compares. A model can reach itself through a field.
  type Pairs = Map<Model, Set<Model>>;
  const reachesNewName = (type: TypeRef, seen: Set<Model>): boolean =>
    collectModelRefs(type).some((name) => {
      const model = byName.get(name);
      if (!model || seen.has(model)) return false;
      seen.add(model);
      if (model.fields.some((field) => renamed.has(field))) return true;
      return collectModelTypeRefs(model).some((inner) => reachesNewName(inner, seen));
    });
  const anyReaches = (types: readonly TypeRef[]): boolean => {
    const seen = new Set<Model>();
    return types.some((type) => reachesNewName(type, seen));
  };
  const fieldsPart = (a: Field, b: Field, pairs: Pairs): boolean =>
    (a.domainName !== b.domainName && (renamed.has(a) || renamed.has(b))) || typesPart(a.type, b.type, pairs);
  const listsPart = (a: readonly TypeRef[], b: readonly TypeRef[], pairs: Pairs): boolean =>
    a.length === b.length ? a.some((type, index) => typesPart(type, b[index]!, pairs)) : anyReaches([...a, ...b]);
  const typesPart = (a: TypeRef, b: TypeRef, pairs: Pairs): boolean => {
    if (a.kind === 'model' && b.kind === 'model') {
      if (a.name === b.name) return false;
      const left = byName.get(a.name);
      const right = byName.get(b.name);
      return left !== undefined && right !== undefined && modelsPart(left, right, pairs);
    }
    if (a.kind === 'nullable' && b.kind === 'nullable') return typesPart(a.inner, b.inner, pairs);
    if (a.kind === 'array' && b.kind === 'array') {
      return typesPart(a.items, b.items, pairs) || listsPart(a.prefixItems ?? [], b.prefixItems ?? [], pairs);
    }
    if (a.kind === 'map' && b.kind === 'map') {
      if (typesPart(a.valueType, b.valueType, pairs)) return true;
      return a.keyType !== undefined && b.keyType !== undefined && typesPart(a.keyType, b.keyType, pairs);
    }
    if (a.kind === 'union' && b.kind === 'union') return listsPart(a.variants, b.variants, pairs);
    // Two forms that the walk cannot pair.
    return anyReaches([a, b]);
  };
  const modelsPart = (left: Model, right: Model, pairs: Pairs): boolean => {
    const compared = pairs.get(left) ?? new Set<Model>();
    if (compared.has(right)) return false;
    pairs.set(left, compared.add(right));
    const fields = new Map(right.fields.map((field) => [field.name, field]));
    for (const field of left.fields) {
      const other = fields.get(field.name);
      if (other !== undefined && fieldsPart(field, other, pairs)) return true;
    }
    return listsPart(left.variants ?? [], right.variants ?? [], pairs);
  };
  return (a, b) => fieldsPart(a, b, new Map());
}

/**
 * The fields that a base is read through: the fields of `model` and, when
 * `model` is a union, the fields of each model that it has as a variant, at
 * any depth. A union component names its variants in `variants`, and a
 * dispatcher names them in its discriminator mapping.
 */
function fieldsReadThrough(
  model: Model,
  byName: ReadonlyMap<string, Model>,
  seen: Set<Model> = new Set<Model>(),
): Field[] {
  // A union component can name itself through a variant.
  if (seen.has(model)) return [];
  seen.add(model);
  const fields = [...model.fields];
  const read = (variant: TypeRef): void => {
    if (variant.kind === 'nullable') return read(variant.inner);
    if (variant.kind === 'union') return variant.variants.forEach(read);
    const target = variant.kind === 'model' ? byName.get(variant.name) : undefined;
    if (target) fields.push(...fieldsReadThrough(target, byName, seen));
  };
  if (model.variants) model.variants.forEach(read);
  else for (const name of Object.values(model.discriminator?.mapping ?? {})) read({ kind: 'model', name });
  return fields;
}
