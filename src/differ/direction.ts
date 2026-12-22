import { dispatchAliases } from '../ir/declared-schema.js';
import type { ApiSpec, Field, Model, PrimitiveType, TypeRef, UnionType } from '../ir/types.js';
import {
  collectResponseHeaders,
  collectModelTypeRefs,
  collectRequestBodyTypes,
  collectResponseBodyTypes,
  collectWebhookTypeRefs,
} from '../ir/types.js';

/**
 * Which side of the wire a model sits on, from the caller's point of view.
 *
 * Requiredness only binds callers on the request side — they must construct
 * every required request field, but they only ever *read* responses. The differ
 * needs that distinction before it can call a newly-required field breaking.
 */
export type ModelDirection = 'request' | 'response' | 'both' | 'unknown';

export type DirectionIndex = ReadonlyMap<string, ModelDirection>;

/**
 * Classify every model in `specs` as request-facing, response-facing, both, or
 * unknown.
 *
 * Pass both the baseline and the candidate spec: a model that was request-facing
 * in either one keeps its request direction for the whole diff, so a schema that
 * moves request → response mid-release doesn't get that release's requiredness
 * changes silently downgraded.
 *
 * Models reachable from neither side (unreferenced schemas, or a spec whose
 * operations weren't supplied) stay `unknown`, which preserves the conservative
 * pre-direction classification.
 */
export function buildDirectionIndex(...specs: ApiSpec[]): DirectionIndex {
  const models = modelsByName(specs);

  const seeds = specs.map((spec) => seedsOf(spec));
  const request = reach(
    seeds.flatMap((seed) => seed.request),
    models,
  ).models;
  const response = reach(
    seeds.flatMap((seed) => seed.response),
    models,
  ).models;

  const index = new Map<string, ModelDirection>();
  for (const name of models.keys()) {
    const inRequest = request.has(name);
    const inResponse = response.has(name);
    index.set(name, inRequest && inResponse ? 'both' : inRequest ? 'request' : inResponse ? 'response' : 'unknown');
  }
  return index;
}

export function directionOf(index: DirectionIndex | undefined, modelName: string): ModelDirection {
  return index?.get(modelName) ?? 'unknown';
}

/**
 * For every enum the SDK reads, the kinds of value at least one reference
 * to it on that side leaves closed: a bit per kind (`valueKind`), read
 * through `readsClosed` alone. An enum the SDK reads nowhere has no entry.
 */
export type EnumReadIndex = ReadonlyMap<string, number>;

/**
 * Where the SDK reads each enum of `baseline`, and whether closed (#762):
 * the enum's sibling of `buildDirectionIndex`, built from the same
 * response-side seeds (`seedsOf`) and by the same walk (`reach`). The SDK
 * reads what a response returns — a success, error, `default` or range body
 * under any media type the IR types, a response header, a paginated list's
 * items and envelope — and what a webhook or a callback delivers, its
 * payload and its parameters; under each, the walk follows what the IR
 * carries: a model's fields, an array's items, a map's values, a nullable
 * wrapper, a union's variants and the models a discriminator names.
 *
 * Two things part it from a model's direction. It is read from the
 * baseline alone, where `buildDirectionIndex` takes both specs: only a
 * client built for the old spec can receive a value it has never seen, so
 * an enum the candidate starts returning, or closes, in the release that
 * adds a value is not read closed by anyone who could meet that value
 * unprepared (the closing is a change of its own). And a field marked
 * `writeOnly` is not followed (`isRead`): no response carries it, so the
 * enum behind it is one a caller sends.
 *
 * A reference is closed to a value unless the enum sits in a union another
 * alternative of which is a primitive that admits the value
 * (`alternativesOf`): `status: { enum: ['available', 'sold'] }` is closed to
 * every value, and `kind: { anyOf: [{ enum: ['cat', 'dog'] }, { type:
 * 'string' }] }` open to every string. One closed reference is enough: an
 * enum read open in one place and closed in another is closed.
 */
export function buildEnumReadIndex(baseline: ApiSpec): EnumReadIndex {
  return reach(seedsOf(baseline, isRead).response, modelsByName([baseline]), isRead).enums;
}

/**
 * Whether the SDK reads `enumName` closed to `value` (#762): at least one
 * reference to the enum on the side the SDK reads — in a response, or in a
 * webhook's or a callback's payload or parameters — in the document the
 * index was built from, the baseline, admits `value` only as a member of
 * the enum. A client built for that document then receives a value it has
 * never seen, and the type a regenerated SDK reads that reference as gains
 * a member, so adding `value` is breaking. `false` when every such
 * reference sits beside a primitive that admits `value` already, when only
 * requests take the enum, when nothing reaches it, and without an index.
 */
export function readsClosed(index: EnumReadIndex | undefined, enumName: string, value: string | number): boolean {
  return ((index?.get(enumName) ?? NO_KIND) & valueKind(value)) !== NO_KIND;
}

/** Whether a response can carry `field`: `writeOnly` says a caller sends it and no response returns it. */
function isRead(field: Field): boolean {
  return field.writeOnly !== true;
}

/**
 * The kinds of value an enum can hold, as bits: what a primitive beside the
 * enum admits (`PRIMITIVE_ADMITS`), and what a reference leaves closed. An
 * integer is its own kind since `{ type: 'integer' }` admits `3` and not
 * `2.5`.
 */
const NO_KIND = 0;
const STRING = 1;
const INTEGER = 2;
const FRACTION = 4;
const EVERY_KIND = STRING | INTEGER | FRACTION;

/**
 * The kind of one enum value, as the IR carries it (`EnumValue.value`): a
 * string or a number. A boolean member reaches the IR as the string
 * `'true'` or `'false'`, and is judged as that string.
 */
function valueKind(value: string | number): number {
  if (typeof value === 'string') return STRING;
  return Number.isInteger(value) ? INTEGER : FRACTION;
}

/**
 * The kinds of value a primitive admits whatever an enum beside it lists,
 * by its `type`: a `string` every string, an `integer` every integer, a
 * `number` every number, an `unknown` all three and a `boolean` none.
 * `unknown` is how the IR types every schema that declares no type it
 * reads: `{}` and `true`, and also `false`, an `additionalProperties`
 * without `type: 'object'` and a `not` (see Boolean schemas in
 * `docs/architecture/ir-types.md`), so the enum beside any of them is
 * open. An array without `items` is not one of them since
 * workos/oagen#866: it is `unknown[]`, and an array admits no value of an
 * enum. A `format` or a limit on the primitive (`pattern`,
 * `maxLength`, `minimum`) does not narrow this: the type an SDK reads the
 * value as is the primitive's, and the differ calls a format or a limit
 * moved on a body the SDK reads additive for the same reason
 * (`classifyConstraintsChange`).
 */
const PRIMITIVE_ADMITS: Record<PrimitiveType['type'], number> = {
  string: STRING,
  integer: INTEGER,
  number: INTEGER | FRACTION,
  unknown: EVERY_KIND,
  boolean: NO_KIND,
};

/** The alternatives of one union, read as one flat list. */
interface Alternatives {
  /**
   * Every alternative that is not a primitive — an enum, a literal, a
   * model, an array, a map, an `allOf` — and a reference to each model a
   * discriminator of the union names.
   */
  members: TypeRef[];
  /** The kinds of value the primitives among the alternatives admit (`PRIMITIVE_ADMITS`). */
  admitted: number;
}

/**
 * The alternatives of `union`: its variants, with a nested union's variants
 * and a nullable wrapper's inner type read as alternatives of the same list
 * (`anyOf: [{ anyOf: [{ enum }, { type: 'integer' }] }, { type: 'string' }]`
 * is `enum | integer | string`), and what the primitives among them admit.
 * Nothing but a primitive admits a value an enum beside it does not list: a
 * literal, another enum, a model — a `$ref` to a component the IR keeps as
 * a named union included — an array and a map are members and admit
 * nothing. An `allOf` is not a list of alternatives: its members narrow one
 * another, so each is a member on its own and the `allOf` admits nothing,
 * here and as a member of another union.
 *
 * A union reaches the models its `discriminator.mapping` names as a
 * dispatcher model reaches its own (`reach`): a target that is not among
 * the variants is a model the union can deliver all the same. Each is a
 * member, a reference to the model of that name; one that names no model
 * leads nowhere. The IR keeps an inline union's target as the document
 * spells the schema it points at (`UnionType.discriminator`), which is the
 * model's name unless the parser named the component otherwise (`pet_dog`
 * is `PetDog`): such a target is not found, as before.
 *
 * One pass over the union and every union nested in it, without recursion,
 * so a union is read once however deep it nests.
 */
function alternativesOf(union: UnionType): Alternatives {
  const members: TypeRef[] = [];
  let admitted = NO_KIND;
  const pending: TypeRef[] = [];
  const open = (inner: UnionType, variants: TypeRef[]): void => {
    for (const target of Object.values(inner.discriminator?.mapping ?? {})) {
      members.push({ kind: 'model', name: target });
    }
    for (const variant of inner.variants) variants.push(variant);
  };
  if (union.compositionKind === 'allOf') {
    open(union, members);
    return { members, admitted };
  }
  open(union, pending);
  while (pending.length > 0) {
    const ref = pending.pop()!;
    if (ref.kind === 'nullable') pending.push(ref.inner);
    else if (ref.kind === 'union' && ref.compositionKind !== 'allOf') open(ref, pending);
    else if (ref.kind === 'primitive') admitted |= PRIMITIVE_ADMITS[ref.type];
    else members.push(ref);
  }
  return { members, admitted };
}

/** The type refs one document's operations and webhooks start from, by the side of the wire the SDK's user meets them on. */
interface Seeds {
  request: TypeRef[];
  response: TypeRef[];
}

/** `follows` says which fields of a list envelope are followed; all of them without one (see `reach`). */
function seedsOf(spec: ApiSpec, follows?: (field: Field) => boolean): Seeds {
  const request: TypeRef[] = [];
  const response: TypeRef[] = [];

  for (const service of spec.services) {
    for (const op of service.operations) {
      if (op.requestBody) request.push(op.requestBody);
      // A body the caller may send under another media type is constructed
      // by the caller just the same, so it is request-facing too.
      for (const { type } of collectRequestBodyTypes(op)) request.push(type);
      // Parameters are caller-supplied too, so a model reached through one is
      // request-facing even when the operation has no body.
      for (const param of [
        ...op.pathParams,
        ...op.queryParams,
        ...(op.bodyOwnedQueryParams ?? []),
        ...op.headerParams,
        ...(op.cookieParams ?? []),
      ]) {
        request.push(param.type);
      }
      response.push(op.response);
      // The iterator yields its item type, which an explicit `dataPath` can
      // point at a model `response` does not reach.
      if (op.pagination) response.push(op.pagination.itemType);
      for (const field of op.pagination?.envelopeFields ?? []) {
        if (!follows || follows(field)) response.push(field.type);
      }
      for (const header of collectResponseHeaders(op)) response.push(header.type);
      for (const { type } of collectResponseBodyTypes(op)) response.push(type);
      for (const success of op.successResponses ?? []) response.push(success.type);
      for (const error of op.errors) if (error.type) response.push(error.type);
      // A callback's payload and parameters are received by the SDK user,
      // as a webhook's are (#382), so they are response-facing too.
      for (const callback of op.callbacks ?? []) {
        for (const ref of collectWebhookTypeRefs(callback)) response.push(ref);
      }
    }
  }
  // A webhook's payload and parameters are received, never constructed, by
  // the SDK user, so they are response-facing: a newly required payload
  // field is something the sender now always provides. Its callbacks'
  // come with it (`collectWebhookTypeRefs` reaches them).
  for (const webhook of spec.webhooks ?? []) {
    for (const ref of collectWebhookTypeRefs(webhook)) response.push(ref);
  }

  return { request, response };
}

/** The models of `specs` by name; of two that share a name, the first document's. */
function modelsByName(specs: ApiSpec[]): Map<string, Model> {
  const models = new Map<string, Model>();
  for (const spec of specs) {
    for (const model of spec.models) if (!models.has(model.name)) models.set(model.name, model);
  }
  return models;
}

/** What one walk from a list of seeds reaches. */
interface Reached {
  /** Every model name reachable from the seeds. */
  models: Set<string>;
  /** Every enum reachable from the seeds, with the kinds of value at least one reference to it leaves closed. */
  enums: Map<string, number>;
}

/**
 * Every model and enum reachable from `seeds`, following model fields (and
 * discriminated-union variants) transitively. `follows` says which fields
 * of a model are followed; all of them without one.
 *
 * Beside each reference travels what the union it is an alternative of
 * admits whatever the enum lists (`alternativesOf`), so that an enum
 * reference knows the kinds of value it alone decides: all of them when it
 * is bare, none a `string` beside it admits. A named union's own variants
 * (`Model.variants`) are alternatives of one another as an inline union's
 * are. An array's items, a map's values and a model's fields start afresh,
 * and so does a model referenced as a variant: what a named union's
 * variants admit is read from that union alone. A map's `keyType` is not
 * followed; the parser writes none.
 */
function reach(seeds: TypeRef[], models: ReadonlyMap<string, Model>, follows?: (field: Field) => boolean): Reached {
  const found = new Set<string>();
  const enums = new Map<string, number>();
  const queue = seeds.map((ref) => ({ ref, admitted: NO_KIND }));

  while (queue.length > 0) {
    const { ref, admitted } = queue.pop()!;
    switch (ref.kind) {
      case 'model': {
        if (found.has(ref.name)) break;
        found.add(ref.name);
        const model = models.get(ref.name);
        if (!model) break;
        // Fields and, for a named union, its variants: alternatives of one
        // another, so walked as the union they are.
        const { variants, compositionKind, ...rest } = model;
        const owner = follows ? { ...rest, fields: rest.fields.filter(follows) } : rest;
        for (const owned of collectModelTypeRefs(owner)) queue.push({ ref: owned, admitted: NO_KIND });
        if (variants) {
          const union: TypeRef = { kind: 'union', variants, ...(compositionKind ? { compositionKind } : {}) };
          queue.push({ ref: union, admitted: NO_KIND });
        }
        const parent = dispatchAliases.get(model);
        if (parent) queue.push({ ref: { kind: 'model', name: parent }, admitted: NO_KIND });
        // A dispatcher model reaches its variants by name, not by field type.
        for (const variant of Object.values(model.discriminator?.mapping ?? {})) {
          queue.push({ ref: { kind: 'model', name: variant }, admitted: NO_KIND });
        }
        break;
      }
      case 'array':
        for (const item of ref.prefixItems ?? []) queue.push({ ref: item, admitted: NO_KIND });
        queue.push({ ref: ref.items, admitted: NO_KIND });
        break;
      case 'nullable':
        queue.push({ ref: ref.inner, admitted });
        break;
      case 'map':
        queue.push({ ref: ref.valueType, admitted: NO_KIND });
        break;
      case 'union': {
        const alternatives = alternativesOf(ref);
        const beside = admitted | alternatives.admitted;
        for (const member of alternatives.members) queue.push({ ref: member, admitted: beside });
        break;
      }
      case 'enum':
        enums.set(ref.name, (enums.get(ref.name) ?? NO_KIND) | (EVERY_KIND & ~admitted));
        break;
      case 'primitive':
      case 'literal':
        break;
    }
  }

  return { models: found, enums };
}
