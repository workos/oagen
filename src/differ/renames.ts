import type { ApiSpec, Model, Operation, TypeRef, Webhook } from '../ir/types.js';
import { assertNever } from '../ir/types.js';
import { effectiveDiscriminator } from './discriminator.js';
import {
  pairMediaTypeBodies,
  requestBodyBodies,
  type MediaTypeBody,
  type RequestBodyMediaTypes,
} from './media-types.js';
import { typeRefsEqual } from './models.js';
import { contentEntries, pairContentEntries, pairResponseHeaders } from './operations.js';
import { locatedParams, paramKey, type ParamCarrier } from './params.js';
import { oneShape, type DocumentShapes } from './shapes.js';
import { callbackKey, webhookKey } from './webhooks.js';

/**
 * The models and the enums that only changed their name between two
 * documents (#868): each old name with its new name. `detectRenames`
 * builds it. `diffModels` and `diffEnums` report each entry as one
 * `model-renamed` or `enum-renamed` change.
 */
export interface Renames {
  models: ReadonlyMap<string, string>;
  enums: ReadonlyMap<string, string>;
}

/** The two kinds of type that a document declares under a name. */
type Named = 'model' | 'enum';

/**
 * For each name, what the other document has in its place: a name of the
 * same kind, or `null` for a type that is not such a name.
 */
type Opposite = Map<string, Set<string | null>>;

/**
 * The names of one kind that can be one side of a rename, with what the
 * walk finds opposite each. A name can be one side of a rename when only
 * one document declares it, and a name that only the other document
 * declares is one shape with it (`candidateNames`).
 */
interface Names {
  /** The names of the old document that can be the old name of a rename. */
  gone: ReadonlySet<string>;
  /** The names of the new document that can be the new name of a rename. */
  come: ReadonlySet<string>;
  /** For each name of `gone`, what the new document has in its place. */
  after: Opposite;
  /** For each name of `come`, what the old document had in its place. */
  before: Opposite;
}

/**
 * Finds the models and the enums that only changed their name (#868).
 *
 * `O` → `N` is a rename when each of these is true:
 *
 * - Only the old document declares `O`, and only the new document
 *   declares `N`.
 * - The two are one shape (`oneShape`, the rule of a renamed field type,
 *   #867). A model that also changed is not a rename.
 * - There is at least one place where the old document has `O` and the
 *   new document has `N`.
 * - In each place where the old document has `O`, the new document has
 *   `N`. In each place where the new document has `N`, the old document
 *   has `O`.
 *
 * Thus the result is one to one. Two old models in the place of one new
 * model are not renames, and one old model in the place of two new models
 * is not a rename. A name that no place holds is not a rename.
 *
 * A place is a position that holds a type in a node that the two
 * documents share. The walk pairs the nodes as the differ pairs them:
 *
 * - A model by its name: each field by name (its type and its
 *   `inheritedFrom`), the variants, the discriminator mapping by key, and
 *   the `bases`.
 * - An operation by its service and its name: each parameter
 *   (`paramKey`), each media type of the request body
 *   (`pairMediaTypeBodies`), each response entry (`pairContentEntries`)
 *   with its media types and its headers, the pagination item type and
 *   each list envelope field.
 * - A webhook (`webhookKey`) and a callback (`callbackKey`): each
 *   parameter, and each media type of the payload.
 *
 * The place of a body is its response entry and its media type, not the
 * body that the IR selects (`response`, `requestBody`): the IR can select
 * the body of another status code or of another media type in the other
 * document (`meetBodies`).
 *
 * In one place the walk reads the two types in step: the items of two
 * arrays, the values of two maps, the inner types of two `nullable`
 * wrappers, and the variants and the mapping of two unions. A wrapper
 * that changed (`Owner` → `Owner[]`) is a place where the new document
 * does not have the name. A place that only one document has (a removed
 * field, a new operation) gives no evidence and is not a miss.
 *
 * The fields of two models that can be a rename (one gone, one new, one
 * shape) are places too. Thus a model that only a renamed model names can
 * be a rename (`Owner.address: Address` → `PetOwner.address: Location`),
 * and a model that names itself can be one. Each such pair is read one
 * time, so the walk terminates.
 *
 * The evidence is a set. The result does not depend on the order of the
 * models, the fields, the operations or the media types of a document.
 *
 * The walk reads the documents only when a pair of names can be a rename
 * (`candidateNames`). A diff without such a pair, which is the usual diff,
 * pays for the comparison of the names only.
 */
export function detectRenames(oldSpec: ApiSpec, newSpec: ApiSpec, shapes: DocumentShapes): Renames {
  const shaped = new Map<string, boolean>();
  /** `oneShape` for two names of one kind. Each pair is compared one time. */
  const oneShaped = (kind: Named, oldName: string, newName: string): boolean => {
    const pair = `${kind}\u0000${oldName}\u0000${newName}`;
    let same = shaped.get(pair);
    if (same === undefined) {
      same = oneShape({ kind, name: oldName }, { kind, name: newName }, shapes);
      shaped.set(pair, same);
    }
    return same;
  };

  const names: Record<Named, Names> = {
    model: candidateNames(
      shapes.old.models,
      shapes.new.models,
      (model) => model.fields.map((field) => field.name),
      (oldName, newName) => oneShaped('model', oldName, newName),
    ),
    enum: candidateNames(
      shapes.old.enums,
      shapes.new.enums,
      (entry) => entry.values.map((value) => value.name),
      (oldName, newName) => oneShaped('enum', oldName, newName),
    ),
  };
  // No pair of names can be a rename: do not read the documents.
  if (names.model.gone.size === 0 && names.enum.gone.size === 0) return { models: new Map(), enums: new Map() };

  const walked = new Set<string>();
  /**
   * Records that `newName` is in the place of `oldName`. When the two
   * models can be a rename, their fields are places also.
   */
  const face = (kind: Named, oldName: string, newName: string): void => {
    if (oldName === newName) return;
    const { gone, come, after, before } = names[kind];
    if (gone.has(oldName)) record(after, oldName, newName);
    if (come.has(newName)) record(before, newName, oldName);
    if (kind !== 'model' || !gone.has(oldName) || !come.has(newName)) return;
    const [oldModel, newModel] = [shapes.old.models.get(oldName), shapes.new.models.get(newName)];
    const pair = `${oldName}\u0000${newName}`;
    if (!oldModel || !newModel || walked.has(pair) || !oneShaped('model', oldName, newName)) return;
    walked.add(pair);
    meetModels(oldModel, newModel);
  };

  /** Records that no name is in the place of each name under `ref`, on the side that has `ref`. */
  const miss = (ref: TypeRef, side: 'old' | 'new'): void =>
    namesUnder(ref, (kind, name) => {
      const { gone, come, after, before } = names[kind];
      if (side === 'old' && gone.has(name)) record(after, name, null);
      if (side === 'new' && come.has(name)) record(before, name, null);
    });

  /** Reads the two types of one place in step. A place that only one document has gives nothing. */
  const meet = (a: TypeRef | undefined, b: TypeRef | undefined): void => {
    if (!a || !b) return;
    if (a.kind === 'model' && b.kind === 'model') return face('model', a.name, b.name);
    if (a.kind === 'enum' && b.kind === 'enum') return face('enum', a.name, b.name);
    if (a.kind === 'array' && b.kind === 'array') {
      for (const [i, item] of (a.prefixItems ?? []).entries()) meet(item, b.prefixItems?.[i]);
      return meet(a.items, b.items);
    }
    if (a.kind === 'nullable' && b.kind === 'nullable') return meet(a.inner, b.inner);
    if (a.kind === 'map' && b.kind === 'map') {
      meet(a.keyType, b.keyType);
      return meet(a.valueType, b.valueType);
    }
    if (a.kind === 'union' && b.kind === 'union') {
      meetLists(a.variants, b.variants);
      return meetMappings(
        effectiveDiscriminator(a.discriminator)?.mapping,
        effectiveDiscriminator(b.discriminator)?.mapping,
      );
    }
    miss(a, 'old');
    miss(b, 'new');
  };

  /**
   * Reads two lists of types: the variants of two unions, or the `bases`
   * of two models. A type that the two lists have under one name
   * (`typeRefsEqual`) is in its own place. The other types pair in order.
   * One that is left has no place in the other document.
   */
  const meetLists = (a: readonly TypeRef[] = [], b: readonly TypeRef[] = []): void => {
    const kept = new Set<number>();
    const rest = a.filter((before) => {
      const index = b.findIndex((after, i) => !kept.has(i) && typeRefsEqual(before, after));
      if (index >= 0) kept.add(index);
      return index < 0;
    });
    const others = b.filter((_, i) => !kept.has(i));
    rest.forEach((before, i) => meet(before, others[i]));
  };

  /** Reads two discriminator mappings key by key. Each target is a model name. */
  const meetMappings = (a: Record<string, string> = {}, b: Record<string, string> = {}): void => {
    for (const key of Object.keys(a)) {
      if (Object.hasOwn(b, key)) face('model', a[key], b[key]);
    }
  };

  const meetModels = (a: Model, b: Model): void => {
    for (const [before, after] of paired(a.fields, b.fields, (field) => field.name)) {
      meet(before.type, after.type);
      meet(before.inheritedFrom, after.inheritedFrom);
    }
    meetLists(a.variants, b.variants);
    meetMappings(effectiveDiscriminator(a.discriminator)?.mapping, effectiveDiscriminator(b.discriminator)?.mapping);
    meetLists(a.bases, b.bases);
  };

  const meetParams = (a: ParamCarrier, b: ParamCarrier): void => {
    const key = ({ loc, p }: ReturnType<typeof locatedParams>[number]): string => paramKey(loc, p.name);
    for (const [before, after] of paired(locatedParams(a), locatedParams(b), key)) meet(before.p.type, after.p.type);
  };

  /**
   * Reads the bodies of two paired entries: a request body, a payload, or
   * one response entry. Each body is read at its media type
   * (`pairMediaTypeBodies`).
   *
   * `oldSelected` and `newSelected` are the types that the IR selects for
   * the two entries (`requestBody`, or the `type` of a response entry).
   * Each is the body of one media type. When that media type has a pair,
   * the pair is the place of the body: the IR can select another media
   * type in the other document (a JSON body added beside a form body), and
   * the two selected types are then two places. When neither has a pair,
   * the two selected types are one place: the body moved to another media
   * type, or the IR has no list of media types for the entry.
   */
  const meetBodies = (
    oldBodies: MediaTypeBody[],
    newBodies: MediaTypeBody[],
    oldSelected: TypeRef | undefined,
    newSelected: TypeRef | undefined,
  ): void => {
    const { pairs } = pairMediaTypeBodies(oldBodies, newBodies, shapes);
    for (const [before, after] of pairs) meet(before.type, after.type);
    if (!pairs.some(([before, after]) => before.own || after.own)) meet(oldSelected, newSelected);
  };

  /** The request body of an operation, or the payload of a webhook or a callback. */
  const meetRequestBodies = (a: RequestBodyMediaTypes, b: RequestBodyMediaTypes): void =>
    meetBodies(requestBodyBodies(a), requestBodyBodies(b), a.requestBody, b.requestBody);

  /** A webhook or a callback, then each callback below it. */
  const meetReceived = (a: Webhook, b: Webhook): void => {
    meetParams(a, b);
    meetRequestBodies(a, b);
    for (const [before, after] of paired(a.callbacks, b.callbacks, callbackKey)) meetReceived(before, after);
  };

  const meetOperations = (a: Operation, b: Operation): void => {
    meetParams(a, b);
    // `locatedParams` does not give the query parameters that the body owns.
    for (const [before, after] of paired(a.bodyOwnedQueryParams, b.bodyOwnedQueryParams, (param) => param.name)) {
      meet(before.type, after.type);
    }
    meetRequestBodies(a, b);
    // Each response entry that the two operations have: the primary
    // response, each other success response, each error, the `default`
    // response and each range response. `response` is the body of the
    // primary entry, which can be another status code in the other
    // document, so the entries are paired and not the two `response` types.
    const newEntries = contentEntries(b);
    const entries = pairContentEntries(contentEntries(a), newEntries);
    for (const entry of newEntries) {
      const old = entries.get(entry);
      if (!old) continue;
      meetBodies(old.bodies, entry.bodies, old.type, entry.type);
      for (const [before, after] of pairResponseHeaders(old.headers, entry.headers).pairs) {
        meet(before.type, after.type);
      }
    }
    meet(a.pagination?.itemType, b.pagination?.itemType);
    const envelope = paired(a.pagination?.envelopeFields, b.pagination?.envelopeFields, (field) => field.name);
    for (const [before, after] of envelope) meet(before.type, after.type);
    for (const [before, after] of paired(a.callbacks, b.callbacks, callbackKey)) meetReceived(before, after);
  };

  for (const [before, after] of paired(oldSpec.models, newSpec.models, (model) => model.name)) {
    meetModels(before, after);
  }
  for (const [before, after] of paired(oldSpec.services, newSpec.services, (service) => service.name)) {
    for (const [oldOp, newOp] of paired(before.operations, after.operations, (op) => op.name)) {
      meetOperations(oldOp, newOp);
    }
  }
  for (const [before, after] of paired(oldSpec.webhooks, newSpec.webhooks, webhookKey)) meetReceived(before, after);

  const renamed = (kind: Named): Map<string, string> => {
    const { come, after, before } = names[kind];
    const renames = new Map<string, string>();
    for (const [oldName, places] of after) {
      const [newName] = places;
      if (places.size !== 1 || newName == null || !come.has(newName)) continue;
      const back = before.get(newName);
      if (back?.size === 1 && back.has(oldName) && oneShaped(kind, oldName, newName)) renames.set(oldName, newName);
    }
    return renames;
  };
  return { models: renamed('model'), enums: renamed('enum') };
}

/**
 * The names that can be one side of a rename, with nothing found yet: a
 * name that only the old document declares and a name that only the new
 * document declares, when the two are one shape (`sameShape`).
 *
 * Two models that are one shape have the same field names, and two enums
 * that are one shape have the same value names (`sameModelShape` and
 * `sameEnumShape` in `shapes.ts`). `members` gives those names. Only two
 * names with the same set of members are compared, so the number of
 * comparisons stays small when each document declares many names that the
 * other document does not declare. `test/differ/renames.test.ts` has a
 * test that fails when `oneShape` accepts a pair with other members ("a
 * rename is exactly a pair that oneShape accepts").
 *
 * A name that is one shape with no name of the other document cannot be in
 * a rename, so the walk does not record what is opposite it. The walk
 * still records that name where it is opposite a name of `gone` or of
 * `come`. Thus the result is the result for the full sets of names.
 */
function candidateNames<T>(
  inOld: ReadonlyMap<string, T>,
  inNew: ReadonlyMap<string, T>,
  members: (declared: T) => string[],
  sameShape: (oldName: string, newName: string) => boolean,
): Names {
  // Each name one time: `oneShape` reads the fields of a model by name, so a
  // field that a model has two times is one field to it.
  const key = (declared: T): string => [...new Set(members(declared))].sort().join('\u0000');
  const comeByMembers = new Map<string, string[]>();
  for (const [name, declared] of inNew) {
    if (inOld.has(name)) continue;
    const membersKey = key(declared);
    comeByMembers.set(membersKey, [...(comeByMembers.get(membersKey) ?? []), name]);
  }
  const gone = new Set<string>();
  const come = new Set<string>();
  if (comeByMembers.size === 0) return { gone, come, after: new Map(), before: new Map() };
  for (const [oldName, declared] of inOld) {
    if (inNew.has(oldName)) continue;
    for (const newName of comeByMembers.get(key(declared)) ?? []) {
      if (!sameShape(oldName, newName)) continue;
      gone.add(oldName);
      come.add(newName);
    }
  }
  return { gone, come, after: new Map(), before: new Map() };
}

function record(opposite: Opposite, name: string, other: string | null): void {
  let places = opposite.get(name);
  if (!places) {
    places = new Set();
    opposite.set(name, places);
  }
  places.add(other);
}

/**
 * Pairs the items of two lists by key, as the differ pairs models, fields,
 * operations and parameters: each key of the new list with the item of
 * the old list that has that key.
 */
function paired<T>(
  oldItems: readonly T[] | undefined,
  newItems: readonly T[] | undefined,
  key: (item: T) => string,
): Array<[T, T]> {
  const oldByKey = new Map((oldItems ?? []).map((item) => [key(item), item]));
  const newByKey = new Map((newItems ?? []).map((item) => [key(item), item]));
  const pairs: Array<[T, T]> = [];
  for (const [itemKey, item] of newByKey) {
    const old = oldByKey.get(itemKey);
    if (old !== undefined) pairs.push([old, item]);
  }
  return pairs;
}

/** Gives each model name and each enum name under `ref`, at each level, with the targets of each discriminator mapping. */
function namesUnder(ref: TypeRef, visit: (kind: Named, name: string) => void): void {
  switch (ref.kind) {
    case 'model':
    case 'enum':
      return visit(ref.kind, ref.name);
    case 'array':
      for (const item of ref.prefixItems ?? []) namesUnder(item, visit);
      return namesUnder(ref.items, visit);
    case 'nullable':
      return namesUnder(ref.inner, visit);
    case 'map':
      if (ref.keyType) namesUnder(ref.keyType, visit);
      return namesUnder(ref.valueType, visit);
    case 'union':
      for (const variant of ref.variants) namesUnder(variant, visit);
      for (const target of Object.values(effectiveDiscriminator(ref.discriminator)?.mapping ?? {}))
        visit('model', target);
      return;
    case 'primitive':
    case 'literal':
      return;
  }
  return assertNever(ref);
}
