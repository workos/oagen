import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import { classifyAndExtractResponse } from '../../src/parser/responses.js';
import type { SchemaObject } from '../../src/parser/schemas.js';
import {
  collectModelRefs,
  collectResponseBodyTypes,
  collectResponseHeaders,
  collectWebhookTypeRefs,
} from '../../src/ir/types.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * workos/oagen#307: a schema that writes `properties` beside `allOf` — what
 * `zod-openapi` writes for `.extend()` of a registered schema — applies
 * both, so an instance has the members' properties and its own. A component
 * kept only its `allOf` members (`Dog { name }`, `breed` dropped although
 * `required` named it), and an inline response body kept only its own
 * properties. A component's own `properties` and `required` are now read as
 * its first `allOf` member (`componentAllOfMembers`), at every level of a
 * `$ref` chain and in a discriminated `allOf` + `oneOf`'s base, with the
 * first declaration of a name kept as `mergeAllOfMembers` keeps it; and a
 * primary response body reads its `allOf` the one way every other site does
 * (`readInlineAllOf`).
 */

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeSpec(name: string, doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-allof-sibling-properties-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

async function parse(label: string, doc: unknown): Promise<{ spec: ApiSpec; warnings: string[] }> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const spec = await parseSpec(await writeSpec(`${label}.json`, doc));
    return { spec, warnings: warn.mock.calls.map(([m]) => String(m)) };
  } finally {
    warn.mockRestore();
  }
}

const str: SchemaObject = { type: 'string' };
const int: SchemaObject = { type: 'integer' };
const bool: SchemaObject = { type: 'boolean' };
const obj = (properties: Record<string, SchemaObject>, extra: SchemaObject = {}): SchemaObject => ({
  type: 'object',
  properties,
  ...extra,
});
const ref = (name: string): SchemaObject => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const ok = (schema: unknown) => ({ '200': { description: 'ok', ...json(schema) } });
const getOp = (operationId: string, schema: unknown) => ({ get: { operationId, responses: ok(schema) } });
const specDoc = (
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  openapi: '3.1.0',
  info: { title: 'allOf sibling properties', version: '1' },
  paths,
  components: { schemas },
  ...extra,
});

/** `Pet { name }`, the issue's base component. */
const pet = obj({ name: str }, { required: ['name'] });

function show(type: TypeRef): string {
  switch (type.kind) {
    case 'array':
      return `${show(type.items)}[]`;
    case 'nullable':
      return `${show(type.inner)} | null`;
    case 'union':
      return `(${type.variants.map(show).join(' | ')})`;
    case 'model':
    case 'enum':
      return type.name;
    case 'primitive':
      return type.type;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'literal':
      return JSON.stringify(type.value);
  }
}

const opsOf = (spec: ApiSpec): Record<string, Operation> =>
  Object.fromEntries(spec.services.flatMap((s) => s.operations).map((op) => [op.name, op]));

const modelOf = (spec: ApiSpec, name: string): Model => {
  const model = spec.models.find((m) => m.name === name);
  if (!model) throw new Error(`model ${name} not found in ${spec.models.map((m) => m.name).join(', ')}`);
  return model;
};

/** Each field as `name: type`, `?` when optional, in model order. */
const fieldsOf = (spec: ApiSpec, name: string): string[] =>
  modelOf(spec, name).fields.map((f) => `${f.name}${f.required ? '' : '?'}: ${show(f.type)}`);

const modelNames = (spec: ApiSpec): string[] => spec.models.map((m) => m.name);

/** Every ordering of `items`. */
const permutations = <T>(items: T[]): T[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, i) =>
        permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
      );

/** The model names a type reaches at any depth — through arrays, maps, nullable wrappers and unions — in order. */
function leafModelNames(type: TypeRef): string[] {
  switch (type.kind) {
    case 'model':
      return [type.name];
    case 'array':
      return leafModelNames(type.items);
    case 'map':
      return leafModelNames(type.valueType);
    case 'nullable':
      return leafModelNames(type.inner);
    case 'union':
      return type.variants.flatMap(leafModelNames);
    default:
      return [];
  }
}

/** Every type reference an operation holds, labelled by where it sits. */
function operationRefs(op: Operation): Array<[string, TypeRef]> {
  const refs: Array<[string, TypeRef]> = [[`${op.name}.response`, op.response]];
  if (op.requestBody) refs.push([`${op.name}.requestBody`, op.requestBody]);
  for (const r of op.successResponses ?? []) refs.push([`${op.name}.${r.statusCode}`, r.type]);
  for (const e of op.errors) if (e.type) refs.push([`${op.name}.${e.statusCode}`, e.type]);
  if (op.defaultResponse?.type) refs.push([`${op.name}.default`, op.defaultResponse.type]);
  for (const r of op.rangeResponses ?? []) if (r.type) refs.push([`${op.name}.${r.range}`, r.type]);
  for (const b of collectResponseBodyTypes(op)) refs.push([`${op.name}.${b.source}`, b.type]);
  for (const h of collectResponseHeaders(op)) refs.push([`${op.name}.${h.name}`, h.type]);
  for (const p of [...op.pathParams, ...op.queryParams, ...op.headerParams, ...(op.cookieParams ?? [])]) {
    refs.push([`${op.name}(${p.name})`, p.type]);
  }
  if (op.pagination) refs.push([`${op.name}.items`, op.pagination.itemType]);
  for (const f of op.pagination?.envelopeFields ?? []) refs.push([`${op.name}.${f.name}`, f.type]);
  return refs;
}

/** Every reference the document holds: from operations, webhooks and model fields. */
function allRefs(spec: ApiSpec): Array<[string, TypeRef]> {
  const refs: Array<[string, TypeRef]> = [];
  for (const op of Object.values(opsOf(spec))) refs.push(...operationRefs(op));
  for (const w of spec.webhooks ?? []) for (const r of collectWebhookTypeRefs(w)) refs.push([`webhook ${w.name}`, r]);
  for (const m of spec.models) {
    for (const f of m.fields) refs.push([`${m.name}.${f.name}`, f.type]);
    // A named union references its variants through `variants`, not a field.
    for (const v of m.variants ?? []) refs.push([`${m.name}.variants`, v]);
  }
  return refs;
}

/** Every model reference that names no model. */
function unresolvedReferences(spec: ApiSpec): string[] {
  const names = new Set(modelNames(spec));
  const found: string[] = [];
  for (const [owner, r] of allRefs(spec))
    for (const name of collectModelRefs(r)) if (!names.has(name)) found.push(`${owner} → ${name}`);
  return found.sort();
}

/** Every model that is neither a component nor referenced by any operation, webhook, model field or dispatcher mapping. */
function orphanedModels(spec: ApiSpec, componentNames: string[]): string[] {
  const referenced = new Set<string>();
  for (const [, r] of allRefs(spec)) for (const name of collectModelRefs(r)) referenced.add(name);
  for (const m of spec.models)
    for (const target of Object.values(m.discriminator?.mapping ?? {})) referenced.add(target);
  return modelNames(spec)
    .filter((name) => !componentNames.includes(name) && !referenced.has(name))
    .sort();
}

/** Nothing dangles, nothing is orphaned, and no name is both a model's and an enum's. */
function expectSound(spec: ApiSpec, componentNames: string[]): void {
  expect(unresolvedReferences(spec)).toEqual([]);
  expect(orphanedModels(spec, componentNames)).toEqual([]);
  const enumNames = new Set(spec.enums.map((e) => e.name));
  expect(modelNames(spec).filter((name) => enumNames.has(name))).toEqual([]);
}

describe('workos/oagen#307: properties written beside allOf', () => {
  /** The issue's document, verbatim. */
  const issueDoc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/dogs/{id}': {
        get: {
          operationId: 'getDog',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'A dog',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Dog' } } },
            },
          },
        },
      },
      '/cats/{id}': {
        get: {
          operationId: 'getCat',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'A cat',
              content: {
                'application/json': {
                  schema: {
                    allOf: [{ $ref: '#/components/schemas/Pet' }],
                    properties: { indoor: { type: 'boolean' } },
                    required: ['indoor'],
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Pet: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
        Dog: {
          allOf: [{ $ref: '#/components/schemas/Pet' }],
          properties: { breed: { type: 'string' } },
          required: ['breed'],
        },
      },
    },
  };

  it("the issue's repro: the component and the inline response body each carry the members' properties and their own", async () => {
    const { spec, warnings } = await parse('issue', issueDoc);
    // The issue's projection of the IR. The schema's own properties come
    // first, then the members', as every merge of a `properties`-beside-
    // composition schema orders them (`foldSiblingProperties`).
    expect(
      spec.models.map(
        ({ fields, name }) =>
          `${name} { ${fields.map(({ name, required }) => `${name}${required ? '' : '?'}`).join(', ')} }`,
      ),
    ).toEqual(['Pet { name }', 'Dog { breed, name }', 'GetCatResponse { indoor, name }']);
    expect(
      spec.services
        .flatMap(({ operations }) => operations)
        .map(({ name, response }) => `${name}: ${JSON.stringify(response)}`),
    ).toEqual(['getDog: {"kind":"model","name":"Dog"}', 'getCat: {"kind":"model","name":"GetCatResponse"}']);
    expect(fieldsOf(spec, 'Dog')).toEqual(['breed: string', 'name: string']);
    expect(fieldsOf(spec, 'GetCatResponse')).toEqual(['indoor: boolean', 'name: string']);
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Dog']);
  });

  it("the issue's cat body reads { indoor, name } at every other inline site", async () => {
    const cat: SchemaObject = { allOf: [ref('Pet')], properties: { indoor: bool }, required: ['indoor'] };
    const { spec, warnings } = await parse(
      'every-site',
      specDoc(
        {
          '/cats': {
            post: {
              operationId: 'createCat',
              parameters: [{ name: 'where', in: 'query', schema: cat }],
              requestBody: json(cat),
              responses: {
                '200': { description: 'ok', ...json(cat), headers: { 'X-Cat': { schema: cat } } },
                '404': { description: 'missing', ...json(cat) },
                default: { description: 'other', ...json(cat) },
              },
            },
            get: { operationId: 'listCats', responses: ok({ type: 'array', items: cat }) },
          },
          '/alt': {
            get: {
              operationId: 'altCat',
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: ref('Pet') }, 'application/vnd.cat+json': { schema: cat } },
                },
              },
            },
          },
        },
        { Pet: pet, Holder: obj({ cat }) },
        {
          webhooks: {
            catAdopted: { post: { requestBody: json(cat), responses: { '200': { description: 'ok' } } } },
          },
        },
      ),
    );
    const ops = opsOf(spec);
    const items = ops.listCats!.response;
    const secondary = collectResponseBodyTypes(ops.altCat!)
      .map((b) => b.type)
      .find((t) => t.kind === 'model' && t.name !== 'Pet')!;
    const sites: Record<string, TypeRef> = {
      response: ops.createCat!.response,
      body: ops.createCat!.requestBody!,
      param: ops.createCat!.queryParams[0]!.type,
      header: ops.createCat!.responseHeaders![0]!.type,
      error: ops.createCat!.errors.find((e) => String(e.statusCode) === '404')!.type!,
      default: ops.createCat!.defaultResponse!.type!,
      items: items.kind === 'array' ? items.items : items,
      secondary,
      field: modelOf(spec, 'Holder').fields[0]!.type,
      webhook: spec.webhooks![0]!.requestBody!,
    };
    for (const [site, type] of Object.entries(sites)) {
      expect(type.kind, site).toBe('model');
      expect(fieldsOf(spec, show(type)), site).toEqual(['indoor: boolean', 'name: string']);
    }
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Holder']);
  });

  it("a $ref chain carries every level's own properties, and what they hold is materialized under each model", async () => {
    const { spec, warnings } = await parse(
      'chain',
      specDoc(
        { '/pups': getOp('getPup', ref('Pup')) },
        {
          Pet: pet,
          Dog: {
            allOf: [ref('Pet')],
            properties: { breed: str, meta: obj({ tag: str }), kind: { type: 'string', enum: ['x', 'y'] } },
            required: ['breed'],
          },
          Puppy: { allOf: [ref('Dog')], properties: { age: int } },
          // No properties of its own: its `required` names an inherited one.
          Pup: { allOf: [ref('Puppy')], required: ['age'] },
        },
      ),
    );
    expect(fieldsOf(spec, 'Dog')).toEqual(['breed: string', 'meta?: DogMeta', 'kind?: DogKind', 'name: string']);
    expect(fieldsOf(spec, 'Puppy')).toEqual([
      'age?: integer',
      'breed: string',
      'meta?: PuppyMeta',
      'kind?: PuppyKind',
      'name: string',
    ]);
    expect(fieldsOf(spec, 'Pup')).toEqual([
      'age: integer',
      'breed: string',
      'meta?: PupMeta',
      'kind?: PupKind',
      'name: string',
    ]);
    // The inline object two `$ref`s up the chain is found for `Pup` as it is
    // for `Puppy` (`findNestedFieldSchema` follows the chain).
    for (const name of ['DogMeta', 'PuppyMeta', 'PupMeta'])
      expect(fieldsOf(spec, name), name).toEqual(['tag?: string']);
    expect(spec.enums.map((e) => `${e.name} [${e.values.map((v) => v.value).join(',')}]`).sort()).toEqual([
      'DogKind [x,y]',
      'PupKind [x,y]',
      'PuppyKind [x,y]',
    ]);
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Dog', 'Puppy', 'Pup']);
  });

  it("the component's own declaration wins over a member's, and a name two members declare keeps its first", async () => {
    const { spec, warnings } = await parse(
      'precedence',
      specDoc(
        {},
        {
          Pet: pet,
          Owner: obj({ id: str, name: int }, { required: ['id'] }),
          Override: { allOf: [ref('Pet')], properties: { name: { type: 'string', enum: ['p', 'q'] } } },
          // Before: `name` twice, `Pet`'s and `Owner`'s.
          TwoRefs: { allOf: [ref('Pet'), ref('Owner')] },
          // A variant's declaration is replaced in place by an always-applying
          // member's, whichever comes first (`mergeAllOfMembers` precedence).
          Late: {
            allOf: [{ oneOf: [obj({ tag: int }), obj({ other: str })] }, obj({ tag: str }, { required: ['tag'] })],
          },
        },
      ),
    );
    expect(fieldsOf(spec, 'Override')).toEqual(['name: OverrideName']);
    expect(spec.enums.find((e) => e.name === 'OverrideName')?.values.map((v) => v.value)).toEqual(['p', 'q']);
    expect(fieldsOf(spec, 'TwoRefs')).toEqual(['name: string', 'id: string']);
    expect(fieldsOf(spec, 'Late')).toEqual(['tag: string', 'other?: string']);
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Owner', 'Override', 'TwoRefs', 'Late']);
  });

  it('an allOf of bare limits beside properties keeps the properties, with the limits conjoined', async () => {
    const { spec, warnings } = await parse(
      'limits',
      specDoc({}, { Bounded: { allOf: [{ minProperties: 1 }], properties: { a: str }, required: ['a'] } }),
    );
    expect(fieldsOf(spec, 'Bounded')).toEqual(['a: string']);
    expect(modelOf(spec, 'Bounded').constraints).toEqual({ minProperties: 1 });
    expect(warnings).toEqual([]);
    expectSound(spec, ['Bounded']);
  });

  it('a discriminated allOf + oneOf carries the own properties into the dispatcher and every variant; a flattened one keeps them required', async () => {
    const { spec, warnings } = await parse(
      'dispatcher',
      specDoc(
        {},
        {
          Pet: pet,
          Dispatch: {
            allOf: [
              ref('Pet'),
              {
                oneOf: [obj({ event: { const: 'created' }, c: str }), obj({ event: { const: 'deleted' }, d: str })],
              },
            ],
            properties: { id: str },
            required: ['id'],
          },
          Flat: {
            allOf: [ref('Pet'), { oneOf: [obj({ c: str }), obj({ d: str })] }],
            properties: { id: str },
            required: ['id'],
          },
        },
      ),
    );
    expect(fieldsOf(spec, 'Dispatch')).toEqual(['id: string', 'name: string']);
    expect(modelOf(spec, 'Dispatch').discriminator).toEqual({
      property: 'event',
      mapping: { created: 'DispatchCreated', deleted: 'DispatchDeleted' },
    });
    // The base is read as the dispatcher model's is (`readComponentAllOfMember`):
    // a `$ref` base member's fields reach every variant too.
    expect(fieldsOf(spec, 'DispatchCreated')).toEqual([
      'id: string',
      'name: string',
      'event?: "created"',
      'c?: string',
    ]);
    expect(fieldsOf(spec, 'DispatchDeleted')).toEqual([
      'id: string',
      'name: string',
      'event?: "deleted"',
      'd?: string',
    ]);
    expect(fieldsOf(spec, 'Flat')).toEqual(['id: string', 'name: string', 'c?: string', 'd?: string']);
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Dispatch', 'Flat']);
  });

  it('the component model and an inline allOf naming it carry the same fields, whichever keyword is written first', async () => {
    const dog = {
      allOf: [ref('Pet')],
      properties: { breed: str, kind: { type: 'string', enum: ['x', 'y'] } },
      required: ['breed'],
    };
    const { spec, warnings } = await parse(
      'agreement',
      specDoc(
        { '/dogs': getOp('getDog', ref('Dog')), '/cats': getOp('getCat', ref('Cat')) },
        {
          Pet: pet,
          Dog: dog,
          // The same schema with `properties` written before `allOf`.
          Cat: { properties: dog.properties, required: dog.required, allOf: dog.allOf },
          Holder: obj({
            dog: { allOf: [ref('Dog'), obj({ z: str })] },
            cat: { properties: { z: str }, allOf: [ref('Cat')] },
          }),
        },
      ),
    );
    expect(fieldsOf(spec, 'Dog')).toEqual(['breed: string', 'kind?: DogKind', 'name: string']);
    expect(fieldsOf(spec, 'Cat')).toEqual(['breed: string', 'kind?: CatKind', 'name: string']);
    expect(fieldsOf(spec, 'HolderDog')).toEqual(['breed: string', 'kind?: DogKind', 'name: string', 'z?: string']);
    expect(fieldsOf(spec, 'HolderCat')).toEqual(['z?: string', 'breed: string', 'kind?: CatKind', 'name: string']);
    expect(show(opsOf(spec).getDog!.response)).toBe('Dog');
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Dog', 'Cat', 'Holder']);
  });

  it('a property named like an `Object.prototype` member beside the members is a field', async () => {
    const { spec, warnings } = await parse(
      'own-names',
      specDoc({}, { Pet: pet, Weird: { allOf: [ref('Pet')], properties: { constructor: str, toString: str } } }),
    );
    expect(fieldsOf(spec, 'Weird')).toEqual(['constructor?: string', 'toString?: string', 'name: string']);
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Weird']);
  });

  describe('a primary response body reads its allOf as a field of the same schema is read', () => {
    it('a lone $ref with nothing added is the reference, two $refs merge; a lone member is the body itself', async () => {
      const { spec, warnings } = await parse(
        'response-readings',
        specDoc(
          {
            '/a': getOp('loneRef', { allOf: [ref('Pet')] }),
            '/b': getOp('refPlusDoc', { allOf: [ref('Pet'), { description: 'doc' }] }),
            '/c': getOp('refPlusLimits', { allOf: [ref('Pet'), { minProperties: 1 }] }),
            // A second `$ref` adds to the first: the merge, as `Holder.two` is typed.
            '/d': getOp('twoRefs', { allOf: [ref('Pet'), ref('Owner')] }),
            '/e': getOp('loneObject', { allOf: [obj({ a: str }, { required: ['a'] })] }),
            '/f': getOp('loneArray', { allOf: [{ type: 'array', items: obj({ x: str }) }] }),
            '/g': getOp('loneEnum', { allOf: [{ type: 'string', enum: ['a', 'b'] }] }),
            '/h': getOp('merged', { allOf: [ref('Pet'), obj({ extra: str })] }),
          },
          {
            Pet: pet,
            Owner: obj({ id: str }, { required: ['id'] }),
            Holder: obj({ two: { allOf: [ref('Pet'), ref('Owner')] }, lone: { allOf: [ref('Pet')] } }),
          },
        ),
      );
      const ops = opsOf(spec);
      const responses = Object.fromEntries(Object.values(ops).map((op) => [op.name, show(op.response)]));
      expect(responses).toEqual({
        loneRef: 'Pet',
        refPlusDoc: 'Pet',
        refPlusLimits: 'Pet',
        twoRefs: 'TwoRefsResponse',
        loneObject: 'LoneObjectResponse',
        loneArray: 'LoneArrayItem[]',
        loneEnum: 'LoneEnumResponse',
        merged: 'MergedResponse',
      });
      expect(fieldsOf(spec, 'LoneObjectResponse')).toEqual(['a: string']);
      expect(fieldsOf(spec, 'LoneArrayItem')).toEqual(['x?: string']);
      expect(fieldsOf(spec, 'MergedResponse')).toEqual(['name: string', 'extra?: string']);
      expect(spec.enums.find((e) => e.name === 'LoneEnumResponse')?.values.map((v) => v.value)).toEqual(['a', 'b']);
      // Before, each reference reading minted a copy of `Pet` under the operation's name.
      expect(
        modelNames(spec)
          .filter((name) => name.endsWith('Response'))
          .sort(),
      ).toEqual(['LoneObjectResponse', 'MergedResponse', 'TwoRefsResponse']);
      expect(fieldsOf(spec, 'TwoRefsResponse')).toEqual(['name: string', 'id: string']);
      expect(fieldsOf(spec, 'Holder')).toEqual(['two?: HolderTwo', 'lone?: Pet']);
      expect(fieldsOf(spec, 'HolderTwo')).toEqual(['name: string', 'id: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Pet', 'Owner', 'Holder']);
    });

    it('classifyAndExtractResponse types a reference reading as the component and mints nothing', () => {
      const componentSchemas = { Pet: pet };
      for (const schema of [
        { allOf: [ref('Pet')] },
        { allOf: [ref('Pet'), { description: 'doc' }] },
        { allOf: [ref('Pet'), { minProperties: 1 }] },
      ]) {
        const result = classifyAndExtractResponse(schema, 'GetPetResponse', componentSchemas);
        expect(result.response).toEqual({ kind: 'model', name: 'Pet' });
        expect(result.inlineModels).toEqual([]);
      }
      // A second `$ref` adds to the first: the merge, under the body's name.
      const two = classifyAndExtractResponse({ allOf: [ref('Pet'), ref('Owner')] }, 'GetPetResponse', {
        Pet: pet,
        Owner: obj({ id: str }, { required: ['id'] }),
      });
      expect(two.response).toEqual({ kind: 'model', name: 'GetPetResponse' });
      expect(two.inlineModels.map((m) => `${m.name} { ${m.fields.map((f) => f.name).join(', ')} }`)).toEqual([
        'GetPetResponse { name, id }',
      ]);
      // A ref no component schema answers is that reference too.
      const unanswered = classifyAndExtractResponse({ allOf: [ref('Pet')] }, 'GetPetResponse');
      expect(unanswered.response).toEqual({ kind: 'model', name: 'Pet' });
      expect(unanswered.inlineModels).toEqual([]);
      // A lone inline member is the body, under the body's name.
      const lone = classifyAndExtractResponse({ allOf: [obj({ a: str })] }, 'GetThingResponse', componentSchemas);
      expect(lone.response).toEqual({ kind: 'model', name: 'GetThingResponse' });
      expect(lone.inlineModels.map((m) => `${m.name} { ${m.fields.map((f) => f.name).join(', ')} }`)).toEqual([
        'GetThingResponse { a }',
      ]);
    });
  });

  describe('declaration precedence at every depth (review round 1)', () => {
    /** `tag` declared on a branch only, under a nested `allOf` on a branch only, by an enum member, and by a plain string member. */
    const branch: SchemaObject = { oneOf: [obj({ tag: int }), obj({ other: str })] };
    const enumMember = obj({ tag: { type: 'string', enum: ['a', 'b'] } });
    const stringMember = obj({ tag: str });
    const tagOf = (spec: ApiSpec, name: string): string | undefined =>
      fieldsOf(spec, name).find((f) => f.startsWith('tag'));

    it('the first always-applying declaration wins, over a branch before it and a member after it', async () => {
      const { spec, warnings } = await parse(
        'three-members',
        specDoc({}, { Comp: { allOf: [branch, enumMember, stringMember] } }),
      );
      // Before: the string member replaced the enum, since the branch's entry stayed replaceable.
      expect(fieldsOf(spec, 'Comp')).toEqual(['tag?: CompTag', 'other?: string']);
      expect(spec.enums.find((e) => e.name === 'CompTag')?.values.map((v) => v.value)).toEqual(['a', 'b']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Comp']);
    });

    it("a nested union's branch literal does not beat a later outer member's string", async () => {
      const { spec, warnings } = await parse(
        'nested-literal',
        specDoc(
          {},
          {
            Comp: {
              allOf: [{ allOf: [{ oneOf: [obj({ tag: { const: 'a' } }), obj({ other: str })] }] }, obj({ tag: str })],
            },
          },
        ),
      );
      // `tag` is the string every instance carries, so a value the other
      // branch allows is accepted; before, the nested branch's literal won.
      expect(fieldsOf(spec, 'Comp')).toEqual(['tag?: string', 'other?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Comp']);
    });

    it('a branch-only declaration stays branch-only two $ref levels down', async () => {
      const { spec, warnings } = await parse(
        'two-levels',
        specDoc(
          {},
          {
            Inner: { allOf: [{ oneOf: [obj({ x: int }), obj({ y: str })] }] },
            Mid: { allOf: [ref('Inner')] },
            Outer: { allOf: [ref('Mid'), obj({ x: str }, { required: ['x'] })] },
          },
        ),
      );
      expect(fieldsOf(spec, 'Inner')).toEqual(['x?: integer', 'y?: string']);
      expect(fieldsOf(spec, 'Mid')).toEqual(['x?: integer', 'y?: string']);
      expect(fieldsOf(spec, 'Outer')).toEqual(['x: string', 'y?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Inner', 'Mid', 'Outer']);
    });

    it('a property named like an `Object.prototype` member reaches the dispatcher and every variant', async () => {
      // Built with `Object.fromEntries`, since `{ __proto__: … }` in a literal sets the prototype.
      const protoProps = Object.fromEntries([
        ['constructor', str],
        ['toString', str],
        ['__proto__', str],
      ]) as Record<string, SchemaObject>;
      const { spec, warnings } = await parse(
        'proto-dispatcher',
        specDoc(
          {},
          {
            Disp: {
              allOf: [
                {
                  oneOf: [
                    obj({ kind: { const: 'a' }, a: str }),
                    obj({ kind: { const: 'b' }, b: str }),
                    // A variant wrapped in its own `allOf`, narrowing `__proto__`.
                    { allOf: [obj({ kind: { const: 'c' } }), obj(Object.fromEntries([['__proto__', int]]))] },
                  ],
                },
              ],
              properties: protoProps,
              required: ['constructor'],
            },
          },
        ),
      );
      const disp = modelOf(spec, 'Disp');
      expect(fieldsOf(spec, 'Disp')).toEqual(['constructor: string', 'toString?: string', '__proto__?: string']);
      expect(disp.discriminator?.property).toBe('kind');
      const mapping = disp.discriminator!.mapping;
      expect(Object.keys(mapping).sort()).toEqual(['a', 'b', 'c']);
      expect(fieldsOf(spec, mapping.a!)).toEqual([
        'constructor: string',
        'toString?: string',
        '__proto__?: string',
        'kind?: "a"',
        'a?: string',
      ]);
      expect(fieldsOf(spec, mapping.b!)).toEqual([
        'constructor: string',
        'toString?: string',
        '__proto__?: string',
        'kind?: "b"',
        'b?: string',
      ]);
      expect(fieldsOf(spec, mapping.c!)).toEqual([
        'constructor: string',
        'toString?: string',
        '__proto__?: integer',
        'kind?: "c"',
      ]);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Disp']);
    });

    it("a field's type is the first always-applying declaration's, whatever the member order", async () => {
      // The string member requires `tag`; a branch requires `other`.
      const requiringString = obj({ tag: str }, { required: ['tag'] });
      const requiringBranch: SchemaObject = {
        oneOf: [obj({ tag: int }), obj({ other: str }, { required: ['other'] })],
      };
      const memberOf = {
        branch: requiringBranch,
        nestedBranch: { allOf: [requiringBranch] },
        enum: enumMember,
        string: requiringString,
      };
      type Kind = keyof typeof memberOf;
      const orders = permutations<Kind>(['branch', 'nestedBranch', 'enum', 'string']);
      const schemas = Object.fromEntries(
        orders.map((order, i) => [`Order${i}`, { allOf: order.map((kind) => memberOf[kind]) }]),
      );
      const { spec, warnings } = await parse('orderings', specDoc({}, schemas));
      for (const [i, order] of orders.entries()) {
        const name = `Order${i}`;
        const first = order.find((kind) => kind === 'enum' || kind === 'string');
        const expected = first === 'enum' ? `${name}Tag` : 'string';
        // `required` is the union of every always-applying member's list, whichever
        // member types the field; a variant's list is not read.
        expect(tagOf(spec, name), `${name}: ${order.join(' > ')}`).toBe(`tag: ${expected}`);
        expect(fieldsOf(spec, name), name).toContain('other?: string');
      }
      expect(warnings).toEqual([]);
      expectSound(spec, Object.keys(schemas));
    });
  });

  describe('nested models are built from the declaration the field is typed from (review round 2)', () => {
    /** A `oneOf` branch declaring an object `child`, under an `allOf`. */
    const Inner: SchemaObject = {
      allOf: [{ oneOf: [obj({ child: obj({ branchField: str }) }), obj({ other: str })] }],
    };
    const Base = obj({ child: obj({ realField: str }) });

    it("Greptile's case: a member's declaration types the field and builds its model, not an earlier branch's", async () => {
      const { spec, warnings } = await parse(
        'chosen-declaration',
        specDoc({}, { Inner, Base, Outer: { allOf: [ref('Inner'), ref('Base')] } }),
      );
      expect(fieldsOf(spec, 'Outer')).toEqual(['child?: OuterChild', 'other?: string']);
      // Before: `OuterChild { branchField }`, the first declaration the lookup met.
      expect(fieldsOf(spec, 'OuterChild')).toEqual(['realField?: string']);
      expect(fieldsOf(spec, 'InnerChild')).toEqual(['branchField?: string']);
      expect(fieldsOf(spec, 'BaseChild')).toEqual(['realField?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Inner', 'Base', 'Outer']);
    });

    it("a branch's declaration is the fallback when no member always declares the field", async () => {
      const { spec, warnings } = await parse(
        'branch-fallback',
        specDoc({}, { Inner, Lone: { allOf: [ref('Inner'), obj({ extra: str })] } }),
      );
      expect(fieldsOf(spec, 'Lone')).toEqual(['child?: LoneChild', 'other?: string', 'extra?: string']);
      expect(fieldsOf(spec, 'LoneChild')).toEqual(['branchField?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Inner', 'Lone']);
    });

    it('array items under the field come from the chosen declaration too', async () => {
      const InnerItems: SchemaObject = {
        allOf: [
          { oneOf: [obj({ children: { type: 'array', items: obj({ branchField: str }) } }), obj({ other: str })] },
        ],
      };
      const BaseItems = obj({ children: { type: 'array', items: obj({ realField: str }) } });
      const { spec, warnings } = await parse(
        'nested-items',
        specDoc({}, { InnerItems, BaseItems, OuterItems: { allOf: [ref('InnerItems'), ref('BaseItems')] } }),
      );
      const children = modelOf(spec, 'OuterItems').fields.find((f) => f.name === 'children')!.type;
      expect(children.kind).toBe('array');
      const item = children.kind === 'array' ? children.items : children;
      expect(fieldsOf(spec, show(item))).toEqual(['realField?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['InnerItems', 'BaseItems', 'OuterItems']);
    });

    it("every ordering of four members builds the nested model from the chosen declaration's fields", async () => {
      const branch: SchemaObject = { oneOf: [obj({ child: obj({ branchField: str }) }), obj({ other: str })] };
      const memberOf = {
        branch,
        nestedBranch: { allOf: [branch] },
        a: obj({ child: obj({ aField: str }) }),
        // `b` requires `child`: the requirement holds whichever declaration types it.
        b: obj({ child: obj({ bField: str }) }, { required: ['child'] }),
      };
      type Kind = keyof typeof memberOf;
      const orders = permutations<Kind>(['branch', 'nestedBranch', 'a', 'b']);
      const schemas = Object.fromEntries(
        orders.map((order, i) => [`Nest${i}`, { allOf: order.map((kind) => memberOf[kind]) }]),
      );
      const { spec, warnings } = await parse('nested-orderings', specDoc({}, schemas));
      for (const [i, order] of orders.entries()) {
        const name = `Nest${i}`;
        const label = `${name}: ${order.join(' > ')}`;
        const always = order.filter((kind) => kind === 'a' || kind === 'b');
        const child = modelOf(spec, name).fields.find((f) => f.name === 'child')!.type;
        expect(show(child), label).toBe(`${name}Child`);
        expect(fieldsOf(spec, name), label).toContain(`child: ${name}Child`);
        // The one model of that name is built from the declaration the field
        // is typed from: the two always-applying declarations conjoined, in
        // their order, as JSON Schema applies both (workos/oagen#308 merge
        // review: the first alone was kept, so a stop field the second
        // declared was read but not a field of the model); the branch
        // declarations contribute nothing, and no other model is minted.
        expect(fieldsOf(spec, `${name}Child`), label).toEqual(always.map((kind) => `${kind}Field?: string`));
        expect(
          modelNames(spec).filter((n) => n === `${name}Child`),
          label,
        ).toHaveLength(1);
      }
      expect(warnings).toEqual([]);
      expectSound(spec, Object.keys(schemas));
    });

    it('the same without a $ref: a oneOf member on the component itself, then a member always declaring the field', async () => {
      const { spec, warnings } = await parse(
        'inline-branch-then-member',
        specDoc(
          {},
          {
            Base,
            Note: { allOf: [{ oneOf: [obj({ child: obj({ branchField: str }) }), obj({ other: str })] }, ref('Base')] },
          },
        ),
      );
      expect(fieldsOf(spec, 'Note')).toEqual(['child?: NoteChild', 'other?: string']);
      expect(fieldsOf(spec, 'NoteChild')).toEqual(['realField?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Base', 'Note']);
    });
  });

  describe('review (MichaelDeBoey)', () => {
    it('a `required` beside a lone $ref, or a second $ref, makes the schema the merge at every site; a bare $ref stays the reference', async () => {
      // `Loose.tag` is optional; a `required` beside the `$ref` makes it required.
      const Loose = obj({ tag: str });
      const refRequired: SchemaObject = { allOf: [ref('Loose')], required: ['tag'] };
      const memberRequired: SchemaObject = { allOf: [ref('Loose'), { required: ['tag'] }] };
      const { spec, warnings } = await parse(
        'required-beside-ref',
        specDoc(
          {
            '/a': getOp('refRequired', refRequired),
            '/b': getOp('memberRequired', memberRequired),
            '/c': getOp('bareRef', { allOf: [ref('Loose')] }),
            '/d': getOp('refDoc', { allOf: [ref('Loose'), { description: 'doc' }] }),
          },
          {
            Loose,
            Owner: obj({ id: str }, { required: ['id'] }),
            Holder: obj({ req: refRequired, member: memberRequired, bare: { allOf: [ref('Loose')] } }),
            // The component rule, the same schema under `components.schemas`.
            Pup: { allOf: [ref('Loose')], required: ['tag'] },
          },
        ),
      );
      const ops = opsOf(spec);
      expect(show(ops.refRequired!.response)).toBe('RefRequiredResponse');
      expect(fieldsOf(spec, 'RefRequiredResponse')).toEqual(['tag: string']);
      expect(show(ops.memberRequired!.response)).toBe('MemberRequiredResponse');
      expect(fieldsOf(spec, 'MemberRequiredResponse')).toEqual(['tag: string']);
      expect(show(ops.bareRef!.response)).toBe('Loose');
      expect(show(ops.refDoc!.response)).toBe('Loose');
      expect(fieldsOf(spec, 'Holder')).toEqual(['req?: HolderReq', 'member?: HolderMember', 'bare?: Loose']);
      expect(fieldsOf(spec, 'HolderReq')).toEqual(['tag: string']);
      expect(fieldsOf(spec, 'HolderMember')).toEqual(['tag: string']);
      expect(fieldsOf(spec, 'Pup')).toEqual(['tag: string']);
      expect(fieldsOf(spec, 'Loose')).toEqual(['tag?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Loose', 'Owner', 'Holder', 'Pup']);
    });

    it("a member's own properties beside its oneOf/anyOf are read: a $ref member's component, an inline member, the dispatcher axis", async () => {
      const flatMember: SchemaObject = {
        properties: { x: str },
        required: ['x'],
        oneOf: [obj({ a: str }), obj({ b: str })],
      };
      const { spec, warnings } = await parse(
        'member-properties-beside-union',
        specDoc(
          { '/dogs': getOp('getDog', { allOf: [ref('Pet'), flatMember] }) },
          {
            Pet: pet,
            // The component's own model flattens the union beside its properties too (#429).
            Base: { properties: { id: str }, required: ['id'], oneOf: [obj({ a: str }), obj({ b: str })] },
            Pup: { allOf: [ref('Base')], properties: { breed: str } },
            Dog: { allOf: [ref('Pet'), flatMember] },
            Disp: {
              allOf: [
                ref('Pet'),
                {
                  properties: { x: str },
                  required: ['x'],
                  oneOf: [obj({ kind: { const: 'a' }, a: str }), obj({ kind: { const: 'b' }, b: str })],
                },
              ],
            },
          },
        ),
      );
      expect(fieldsOf(spec, 'Base')).toEqual(['id: string', 'a?: string', 'b?: string']);
      expect(fieldsOf(spec, 'Pup')).toEqual(['breed?: string', 'id: string', 'a?: string', 'b?: string']);
      expect(fieldsOf(spec, 'Dog')).toEqual(['name: string', 'x: string', 'a?: string', 'b?: string']);
      // The same schema as a response body has the same fields.
      expect(fieldsOf(spec, show(opsOf(spec).getDog!.response))).toEqual(fieldsOf(spec, 'Dog'));
      expect(fieldsOf(spec, 'Disp')).toEqual(['name: string', 'x: string']);
      expect(modelOf(spec, 'Disp').discriminator?.property).toBe('kind');
      expect(fieldsOf(spec, 'DispA')).toEqual(['name: string', 'x: string', 'kind?: "a"', 'a?: string']);
      expect(fieldsOf(spec, 'DispB')).toEqual(['name: string', 'x: string', 'kind?: "b"', 'b?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Pet', 'Base', 'Pup', 'Dog', 'Disp']);
    });

    it("a union no discriminator dispatches builds no variant model, so nothing nested under a branch takes a field model's name", async () => {
      const { spec, warnings } = await parse(
        'flattened-builds-no-variants',
        specDoc(
          {},
          {
            Flat: {
              allOf: [
                { oneOf: [obj({ child: obj({ branchField: str }) }, { title: 'Branch' }), obj({ other: str })] },
                obj({ child: obj({ realField: str }) }),
              ],
            },
          },
        ),
      );
      expect(fieldsOf(spec, 'Flat')).toEqual(['child?: FlatChild', 'other?: string']);
      expect(fieldsOf(spec, 'FlatChild')).toEqual(['realField?: string']);
      expect(modelNames(spec).sort()).toEqual(['Flat', 'FlatChild']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Flat']);
    });

    it('a single const-pinned variant dispatches: its model is built and the mapping names it', async () => {
      const { spec, warnings } = await parse(
        'single-variant-dispatch',
        specDoc(
          {},
          { Pet: pet, Single: { allOf: [ref('Pet'), { oneOf: [obj({ kind: { const: 'only' }, v: str })] }] } },
        ),
      );
      expect(fieldsOf(spec, 'Single')).toEqual(['name: string']);
      expect(modelOf(spec, 'Single').discriminator).toEqual({ property: 'kind', mapping: { only: 'SingleOnly' } });
      expect(fieldsOf(spec, 'SingleOnly')).toEqual(['name: string', 'kind?: "only"', 'v?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Pet', 'Single']);
    });
  });

  describe('an inherited declaration mints everything its type reaches (review round 3)', () => {
    /** `Dog` declares, beside its `allOf`, a field of each container kind holding inline objects. */
    const Dog: SchemaObject = {
      allOf: [ref('Pet')],
      properties: {
        meta: { type: 'object', additionalProperties: obj({ v: str }) },
        tags: { type: 'array', items: obj({ t: str }) },
        shape: { oneOf: [obj({ radius: str }), obj({ side: str })] },
        maybe: { oneOf: [obj({ m: str }), { type: 'null' }] },
        deep: {
          type: 'object',
          additionalProperties: { type: 'array', items: { oneOf: [obj({ d: str }), { type: 'null' }] } },
        },
      },
    };
    /** The fields of every model `field`'s type reaches on `model`, each model's own, in order. */
    const reached = (spec: ApiSpec, model: string, field: string): string[][] =>
      leafModelNames(modelOf(spec, model).fields.find((f) => f.name === field)!.type).map((name) =>
        fieldsOf(spec, name),
      );

    it('a map, an array, a union, a nullable object and a map of arrays of nullable objects, inherited one and two levels', async () => {
      const { spec, warnings } = await parse(
        'inherited-containers',
        specDoc({}, { Pet: pet, Dog, Puppy: { allOf: [ref('Dog')] }, Pup: { allOf: [ref('Puppy')] } }),
      );
      for (const name of ['Dog', 'Puppy', 'Pup']) {
        // Typed under the inheriting component, as `extractAllOfModel` types every inherited field …
        for (const field of ['meta', 'tags', 'shape', 'maybe', 'deep']) {
          const type = modelOf(spec, name).fields.find((f) => f.name === field)!.type;
          for (const leaf of leafModelNames(type))
            expect(leaf.startsWith(name), `${name}.${field} → ${leaf}`).toBe(true);
        }
        // … and every model the type reaches exists with the declaration's fields (round 3: an
        // inherited map's values were typed but never built).
        expect(reached(spec, name, 'meta'), `${name}.meta`).toEqual([['v?: string']]);
        expect(reached(spec, name, 'tags'), `${name}.tags`).toEqual([['t?: string']]);
        expect(reached(spec, name, 'shape'), `${name}.shape`).toEqual([['radius?: string'], ['side?: string']]);
        expect(reached(spec, name, 'maybe'), `${name}.maybe`).toEqual([['m?: string']]);
        expect(reached(spec, name, 'deep'), `${name}.deep`).toEqual([['d?: string']]);
      }
      expect(warnings).toEqual([]);
      expectSound(spec, ['Pet', 'Dog', 'Puppy', 'Pup']);
    });
  });

  describe('a wrapper that adds `required` to a lone member is the merge (review round 4)', () => {
    const named = obj({ name: str });
    const wrapped: SchemaObject = { allOf: [named], required: ['name'] };

    it("Greptile's case: `required` beside a lone object member keeps `name` required at a field, a body, a 404 and a component", async () => {
      const { spec, warnings } = await parse(
        'wrapper-required',
        specDoc(
          {
            '/things': {
              get: {
                operationId: 'getThing',
                responses: {
                  '200': { description: 'ok', ...json(wrapped) },
                  '404': { description: 'missing', ...json(wrapped) },
                },
              },
            },
          },
          { Holder: obj({ thing: wrapped }), Comp: wrapped },
        ),
      );
      const op = opsOf(spec).getThing!;
      expect(fieldsOf(spec, show(op.response))).toEqual(['name: string']);
      expect(fieldsOf(spec, show(op.errors.find((e) => String(e.statusCode) === '404')!.type!))).toEqual([
        'name: string',
      ]);
      expect(fieldsOf(spec, 'Holder')).toEqual(['thing?: HolderThing']);
      expect(fieldsOf(spec, 'HolderThing')).toEqual(['name: string']);
      expect(fieldsOf(spec, 'Comp')).toEqual(['name: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Holder', 'Comp']);
    });

    it('a `required` beside a lone array member constrains nothing: the array is unwrapped, its items as written', async () => {
      const list: SchemaObject = { allOf: [{ type: 'array', items: obj({ x: str }) }], required: ['x'] };
      const { spec, warnings } = await parse(
        'wrapper-required-array',
        specDoc({ '/lists': getOp('getList', list) }, { Holder: obj({ list }) }),
      );
      const field = modelOf(spec, 'Holder').fields.find((f) => f.name === 'list')!.type;
      expect(field.kind).toBe('array');
      expect(fieldsOf(spec, show(field.kind === 'array' ? field.items : field))).toEqual(['x?: string']);
      const body = opsOf(spec).getList!.response;
      expect(body.kind).toBe('array');
      expect(fieldsOf(spec, show(body.kind === 'array' ? body.items : body))).toEqual(['x?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Holder']);
    });

    it('a wrapper carrying only a `description` or limits still unwraps, the limits carried', async () => {
      const described: SchemaObject = { allOf: [named], description: 'doc' };
      const limited: SchemaObject = { allOf: [named], minProperties: 1 };
      const { spec, warnings } = await parse(
        'wrapper-doc-only',
        specDoc({ '/things': getOp('getThing', described) }, { Holder: obj({ a: described, b: limited }) }),
      );
      expect(fieldsOf(spec, 'Holder')).toEqual(['a?: HolderA', 'b?: HolderB']);
      expect(fieldsOf(spec, 'HolderA')).toEqual(['name?: string']);
      expect(fieldsOf(spec, 'HolderB')).toEqual(['name?: string']);
      expect(modelOf(spec, 'HolderB').constraints).toEqual({ minProperties: 1 });
      expect(fieldsOf(spec, show(opsOf(spec).getThing!.response))).toEqual(['name?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Holder']);
    });
  });

  describe('on main (merge round 1)', () => {
    it('`required` beside a $ref adds to the component only when it declares properties: an array, enum or union component stays the reference', async () => {
      const listRequired: SchemaObject = { allOf: [ref('Pets')], required: ['name'] };
      const { spec, warnings } = await parse(
        'required-beside-array-ref',
        specDoc(
          { '/pets': getOp('listPets', listRequired) },
          {
            Pet: pet,
            Pets: { type: 'array', items: ref('Pet') },
            Kind: { type: 'string', enum: ['a', 'b'] },
            Either: { oneOf: [obj({ a: str }), obj({ b: str })] },
            Holder: obj({
              pets: listRequired,
              kind: { allOf: [ref('Kind')], required: ['x'] },
              either: { allOf: [ref('Either')], required: ['a'] },
              // An object component declares properties: the `required` adds to it.
              pet: { allOf: [ref('Pet')], required: ['name'] },
            }),
          },
        ),
      );
      // Greptile's case: an array stayed an array before the review rounds and does again.
      expect(fieldsOf(spec, 'Holder')).toEqual(['pets?: Pet[]', 'kind?: Kind', 'either?: Either', 'pet?: HolderPet']);
      expect(fieldsOf(spec, 'HolderPet')).toEqual(['name: string']);
      expect(show(opsOf(spec).listPets!.response)).toBe('Pet[]');
      expect(modelNames(spec)).not.toContain('ListPetsResponse');
      expect(warnings).toEqual([]);
      expectSound(spec, ['Pet', 'Either', 'Holder']);
    });

    it('an anyOf axis dispatches and builds its variants exactly as a oneOf axis does, one variant or several', async () => {
      const only = obj({ kind: { const: 'only' }, value: str });
      const { spec, warnings } = await parse(
        'anyof-dispatch',
        specDoc(
          {},
          {
            Pet: pet,
            AnyOne: { allOf: [{ anyOf: [only] }] },
            OneOne: { allOf: [{ oneOf: [only] }] },
            // Consts of more than one letter: `deriveDiscriminatedVariantName` handed
            // a variant the parent's own name when the parent started with the const
            // (`AnyTwo` starts with `A`), until workos/oagen#430.
            AnyTwo: {
              allOf: [
                ref('Pet'),
                { anyOf: [obj({ kind: { const: 'cat' }, a: str }), obj({ kind: { const: 'dog' }, b: str })] },
              ],
            },
          },
        ),
      );
      for (const name of ['AnyOne', 'OneOne']) {
        expect(fieldsOf(spec, name), name).toEqual([]);
        expect(modelOf(spec, name).discriminator, name).toEqual({ property: 'kind', mapping: { only: `${name}Only` } });
        expect(fieldsOf(spec, `${name}Only`), name).toEqual(['kind?: "only"', 'value?: string']);
      }
      expect(fieldsOf(spec, 'AnyTwo')).toEqual(['name: string']);
      expect(modelOf(spec, 'AnyTwo').discriminator).toEqual({
        property: 'kind',
        mapping: { cat: 'AnyTwoCat', dog: 'AnyTwoDog' },
      });
      expect(fieldsOf(spec, 'AnyTwoCat')).toEqual(['name: string', 'kind?: "cat"', 'a?: string']);
      expect(fieldsOf(spec, 'AnyTwoDog')).toEqual(['name: string', 'kind?: "dog"', 'b?: string']);
      expect(warnings).toEqual([]);
      expectSound(spec, ['Pet', 'AnyOne', 'OneOne', 'AnyTwo']);
    });
  });
});

/**
 * workos/oagen#430: a discriminated `allOf` variant was named for its const
 * prefixed with the component's name, except when the name already started
 * with the const: `CatEvent`'s `cat` variant was named `CatEvent` and took
 * the dispatcher's place, while the same document with the component named
 * `PetEvent` dispatched to `PetEventCat` and `PetEventDog`.
 */
describe("workos/oagen#430: a discriminated variant never takes its component's name", () => {
  const event = obj({ id: str }, { required: ['id'] });
  const variant = (kind: string, own: Record<string, SchemaObject>): SchemaObject =>
    obj({ kind: { type: 'string', const: kind }, ...own }, { required: ['kind'] });
  const cat = variant('cat', { meow: str });
  const dog = variant('dog', { bark: str });

  for (const keyword of ['oneOf', 'anyOf'] as const) {
    it(`the issue's document: \`CatEvent\` dispatches as \`PetEvent\` does (${keyword})`, async () => {
      for (const name of ['CatEvent', 'PetEvent']) {
        const { spec, warnings } = await parse(
          `${name}-${keyword}`,
          specDoc(
            { '/cat-events': getOp('getCatEvent', ref(name)) },
            { Event: event, [name]: { allOf: [ref('Event'), { [keyword]: [cat, dog] }] } },
          ),
        );
        expect(show(opsOf(spec).getCatEvent!.response), name).toBe(name);
        expect(fieldsOf(spec, name), name).toEqual(['id: string']);
        expect(modelOf(spec, name).discriminator, name).toEqual({
          property: 'kind',
          mapping: { cat: `${name}Cat`, dog: `${name}Dog` },
        });
        expect(fieldsOf(spec, `${name}Cat`), name).toEqual(['id: string', 'kind: "cat"', 'meow?: string']);
        expect(fieldsOf(spec, `${name}Dog`), name).toEqual(['id: string', 'kind: "dog"', 'bark?: string']);
        expect(modelNames(spec).sort(), name).toEqual(['Event', name, `${name}Cat`, `${name}Dog`].sort());
        expect(warnings, name).toEqual([]);
        expectSound(spec, ['Event', name]);
      }
    });
  }

  it("a const that is the component's whole name, one word or several, is prefixed with it too", async () => {
    const { spec, warnings } = await parse(
      'const-is-component-name',
      specDoc(
        {},
        {
          Event: event,
          Cat: { allOf: [ref('Event'), { oneOf: [cat, dog] }] },
          CatEvent: {
            allOf: [
              ref('Event'),
              { oneOf: [variant('cat_event', { meow: str }), variant('dog_event', { bark: str })] },
            ],
          },
        },
      ),
    );
    expect(fieldsOf(spec, 'Cat')).toEqual(['id: string']);
    expect(modelOf(spec, 'Cat').discriminator).toEqual({ property: 'kind', mapping: { cat: 'CatCat', dog: 'CatDog' } });
    expect(fieldsOf(spec, 'CatCat')).toEqual(['id: string', 'kind: "cat"', 'meow?: string']);
    expect(fieldsOf(spec, 'CatDog')).toEqual(['id: string', 'kind: "dog"', 'bark?: string']);
    // A const of several words stands alone, as before, unless it is the component's name.
    expect(fieldsOf(spec, 'CatEvent')).toEqual(['id: string']);
    expect(modelOf(spec, 'CatEvent').discriminator).toEqual({
      property: 'kind',
      mapping: { cat_event: 'CatEventCatEvent', dog_event: 'DogEvent' },
    });
    expect(fieldsOf(spec, 'CatEventCatEvent')).toEqual(['id: string', 'kind: "cat_event"', 'meow?: string']);
    expect(fieldsOf(spec, 'DogEvent')).toEqual(['id: string', 'kind: "dog_event"', 'bark?: string']);
    expect(warnings).toEqual([]);
    expectSound(spec, ['Event', 'Cat', 'CatEvent']);
  });

  it("a const that gives no name would name its variant as the component: the union is flattened, as two variants of one name's is", async () => {
    for (const nameless of ['', '-']) {
      const { spec, warnings } = await parse(
        `nameless-const-${nameless.length}`,
        specDoc(
          {},
          { Event: event, CatEvent: { allOf: [ref('Event'), { oneOf: [variant(nameless, { meow: str }), dog] }] } },
        ),
      );
      expect(modelOf(spec, 'CatEvent').discriminator, nameless).toBeUndefined();
      // `kind` is typed as the union of the variants' declarations, an enum
      // of the two consts, as the same schema inline types it (#398: the
      // first variant's const alone).
      expect(fieldsOf(spec, 'CatEvent'), nameless).toEqual([
        'id: string',
        'kind?: CatEventKind',
        'meow?: string',
        'bark?: string',
      ]);
      expect(
        spec.enums.find((e) => e.name === 'CatEventKind')?.values.map((v) => v.value),
        nameless,
      ).toEqual([nameless, 'dog']);
      expect(modelNames(spec).sort(), nameless).toEqual(['CatEvent', 'Event']);
      expect(warnings, nameless).toEqual([]);
      expectSound(spec, ['Event', 'CatEvent']);
    }
  });

  // Review: a variant name this rule mints may already be another model's,
  // and the variant was folded onto whichever model had more fields.
  const catEvent = { allOf: [ref('Event'), { oneOf: [cat, dog] }] };
  const catEventOps = {
    '/cat-events': getOp('getCatEvent', ref('CatEvent')),
    '/cat-event-cats': getOp('getCatEventCat', ref('CatEventCat')),
  };

  it('a name a component holds with another shape: the variant steps by number, the mapping with it, in any order', async () => {
    // The review's document: a `CatEventCat` of its own, with more fields than the `cat` variant.
    const schemas: Record<string, SchemaObject> = {
      Event: event,
      CatEvent: catEvent,
      CatEventCat: obj({ a: str, b: str, c: str, d: str }),
    };
    for (const order of permutations(Object.keys(schemas))) {
      const { spec, warnings } = await parse(
        `component-holds-${order.join('-')}`,
        specDoc(catEventOps, Object.fromEntries(order.map((key) => [key, schemas[key]]))),
      );
      expect(modelOf(spec, 'CatEvent').discriminator, order.join()).toEqual({
        property: 'kind',
        mapping: { cat: 'CatEventCat2', dog: 'CatEventDog' },
      });
      expect(fieldsOf(spec, 'CatEventCat2'), order.join()).toEqual(['id: string', 'kind: "cat"', 'meow?: string']);
      expect(fieldsOf(spec, 'CatEventCat'), order.join()).toEqual([
        'a?: string',
        'b?: string',
        'c?: string',
        'd?: string',
      ]);
      expect(show(opsOf(spec).getCatEventCat!.response), order.join()).toBe('CatEventCat');
      expect(modelNames(spec).sort(), order.join()).toEqual(
        ['CatEvent', 'CatEventCat', 'CatEventCat2', 'CatEventDog', 'Event'].sort(),
      );
      expect(warnings, order.join()).toEqual([]);
      expectSound(spec, ['Event', 'CatEvent', 'CatEventCat']);
    }
  });

  it('a component of the identical shape is shared, and keeps its own documentation', async () => {
    const same = obj(
      { id: str, kind: { type: 'string', const: 'cat' }, meow: str },
      { required: ['id', 'kind'], description: 'A cat event.' },
    );
    for (const order of [
      ['Event', 'CatEvent', 'CatEventCat'],
      ['Event', 'CatEventCat', 'CatEvent'],
    ]) {
      const schemas: Record<string, SchemaObject> = { Event: event, CatEvent: catEvent, CatEventCat: same };
      const { spec, warnings } = await parse(
        `component-shares-${order.join('-')}`,
        specDoc(catEventOps, Object.fromEntries(order.map((key) => [key, schemas[key]]))),
      );
      expect(modelOf(spec, 'CatEvent').discriminator?.mapping, order.join()).toEqual({
        cat: 'CatEventCat',
        dog: 'CatEventDog',
      });
      expect(fieldsOf(spec, 'CatEventCat'), order.join()).toEqual(['id: string', 'kind: "cat"', 'meow?: string']);
      expect(modelOf(spec, 'CatEventCat').description, order.join()).toBe('A cat event.');
      expect(modelNames(spec).sort(), order.join()).toEqual(['CatEvent', 'CatEventCat', 'CatEventDog', 'Event']);
      expect(warnings, order.join()).toEqual([]);
      expectSound(spec, ['Event', 'CatEvent', 'CatEventCat']);
    }
  });

  it("a name an enum, a named union's variant or another component's field object holds steps too", async () => {
    const holders: Record<string, Record<string, SchemaObject>> = {
      enum: { CatEventCat: { type: 'string', enum: ['a', 'b'] } },
      'named union': { EventCat: { oneOf: [variant('cat', { z1: str, z2: str, z3: str }), variant('dog', {})] } },
      'field object': { Cat: obj({ event_cat: obj({ x: str }) }) },
    };
    for (const [label, holder] of Object.entries(holders)) {
      const { spec, warnings } = await parse(
        `holder-${label.replace(' ', '-')}`,
        specDoc(
          { '/cat-events': getOp('getCatEvent', ref('CatEvent')) },
          { Event: event, CatEvent: catEvent, ...holder },
        ),
      );
      expect(modelOf(spec, 'CatEvent').discriminator?.mapping, label).toEqual({
        cat: 'CatEventCat2',
        dog: 'CatEventDog',
      });
      expect(fieldsOf(spec, 'CatEventCat2'), label).toEqual(['id: string', 'kind: "cat"', 'meow?: string']);
      expect(warnings, label).toEqual([]);
      expectSound(spec, ['Event', 'CatEvent', ...Object.keys(holder)]);
    }
  });

  it("an identical component's nested object is shared with it, and the variant builds nothing of its own", async () => {
    const owner = obj({ name: str });
    const { spec, warnings } = await parse(
      'identical-with-nested',
      specDoc(catEventOps, {
        Event: event,
        CatEvent: { allOf: [ref('Event'), { oneOf: [variant('cat', { owner }), dog] }] },
        CatEventCat: obj({ id: str, kind: { type: 'string', const: 'cat' }, owner }, { required: ['id', 'kind'] }),
      }),
    );
    expect(modelOf(spec, 'CatEvent').discriminator?.mapping).toEqual({ cat: 'CatEventCat', dog: 'CatEventDog' });
    expect(fieldsOf(spec, 'CatEventCat')).toEqual(['id: string', 'kind: "cat"', 'owner?: CatEventCatOwner']);
    expect(fieldsOf(spec, 'CatEventCatOwner')).toEqual(['name?: string']);
    expect(modelNames(spec).sort()).toEqual(['CatEvent', 'CatEventCat', 'CatEventCatOwner', 'CatEventDog', 'Event']);
    expect(warnings).toEqual([]);
    expectSound(spec, ['Event', 'CatEvent', 'CatEventCat']);
  });

  it("a variant identical to another component's field object keeps its own model, which a later enum of the name does not move", async () => {
    // The field object could be renamed through its own site; the mapping must not name it.
    const { spec } = await parse(
      'identical-field-object',
      specDoc(
        {
          '/cat-events': getOp('getCatEvent', ref('CatEvent')),
          '/cat': {
            get: {
              operationId: 'getCat',
              tags: ['Cat'],
              parameters: [{ name: 'event_cat', in: 'query', schema: { type: 'string', enum: ['x', 'y'] } }],
              responses: ok(ref('Cat')),
            },
          },
        },
        {
          Event: event,
          CatEvent: catEvent,
          Cat: obj({
            event_cat: obj(
              { id: str, kind: { type: 'string', const: 'cat' }, meow: str },
              { required: ['id', 'kind'] },
            ),
          }),
        },
        { tags: [{ name: 'Cat' }] },
      ),
    );
    expect(modelOf(spec, 'CatEvent').discriminator?.mapping).toEqual({ cat: 'CatEventCat', dog: 'CatEventDog' });
    expect(fieldsOf(spec, 'CatEventCat')).toEqual(['id: string', 'kind: "cat"', 'meow?: string']);
    expect(fieldsOf(spec, 'Cat')).toEqual(['event_cat?: CatEventCat']);
    expect(unresolvedReferences(spec)).toEqual([]);
    expect(orphanedModels(spec, ['Event', 'CatEvent', 'Cat'])).toEqual([]);
  });

  it('a name held under the variant steps the whole variant, the models nested under it moving with it', async () => {
    const owned = { allOf: [ref('Event'), { oneOf: [variant('cat', { owner: obj({ name: str }) }), dog] }] };
    const { spec, warnings } = await parse(
      'nested-name-held',
      specDoc({}, { Event: event, CatEvent: owned, CatEventCatOwner: obj({ age: int }) }),
    );
    expect(modelOf(spec, 'CatEvent').discriminator?.mapping).toEqual({ cat: 'CatEventCat2', dog: 'CatEventDog' });
    expect(fieldsOf(spec, 'CatEventCat2')).toEqual(['id: string', 'kind: "cat"', 'owner?: CatEventCat2Owner']);
    expect(fieldsOf(spec, 'CatEventCat2Owner')).toEqual(['name?: string']);
    expect(fieldsOf(spec, 'CatEventCatOwner')).toEqual(['age?: integer']);
    expect(modelNames(spec)).not.toContain('CatEventCat');
    expect(warnings).toEqual([]);
    expectSound(spec, ['Event', 'CatEvent', 'CatEventCatOwner']);
  });

  it("a variant an earlier dispatcher's variant holds with another shape steps; an identical one is shared", async () => {
    const userEvent = (own: Record<string, SchemaObject>): SchemaObject => ({
      allOf: [
        ref('Event'),
        {
          oneOf: [
            obj({ type: { type: 'string', const: 'user.created' }, ...own }, { required: ['type'] }),
            obj({ type: { type: 'string', const: 'user.deleted' } }, { required: ['type'] }),
          ],
        },
      ],
    });
    const mappingOf = (spec: ApiSpec, name: string) => modelOf(spec, name).discriminator?.mapping;

    for (const [first, second] of [
      ['EventA', 'EventB'],
      ['EventB', 'EventA'],
    ]) {
      const schemas: Record<string, SchemaObject> = { EventA: userEvent({ a: str }), EventB: userEvent({ b: str }) };
      const { spec, warnings } = await parse(
        `two-dispatchers-${first}`,
        specDoc({}, { Event: event, [first]: schemas[first], [second]: schemas[second] }),
      );
      // The first in the document keeps the name; the other steps.
      expect(mappingOf(spec, first), first).toEqual({ 'user.created': 'UserCreated', 'user.deleted': 'UserDeleted' });
      expect(mappingOf(spec, second), first).toEqual({ 'user.created': 'UserCreated2', 'user.deleted': 'UserDeleted' });
      const own = (name: string) => (name === 'EventA' ? 'a?: string' : 'b?: string');
      expect(fieldsOf(spec, 'UserCreated'), first).toEqual(['id: string', 'type: "user.created"', own(first)]);
      expect(fieldsOf(spec, 'UserCreated2'), first).toEqual(['id: string', 'type: "user.created"', own(second)]);
      expect(warnings, first).toEqual([]);
      expectSound(spec, ['Event', 'EventA', 'EventB']);
    }

    const { spec } = await parse(
      'two-dispatchers-identical',
      specDoc({}, { Event: event, EventA: userEvent({ a: str }), EventB: userEvent({ a: str }) }),
    );
    expect(mappingOf(spec, 'EventA')).toEqual({ 'user.created': 'UserCreated', 'user.deleted': 'UserDeleted' });
    expect(mappingOf(spec, 'EventB')).toEqual({ 'user.created': 'UserCreated', 'user.deleted': 'UserDeleted' });
    expect(modelNames(spec).sort()).toEqual(['Event', 'EventA', 'EventB', 'UserCreated', 'UserDeleted']);
  });

  it("a variant whose nameless const sits in an `allOf` wrapper keeps the wrapper's fields when the union is flattened", async () => {
    // The review's document, spelled with `oneOf` and with `anyOf` (#430 review).
    for (const keyword of ['oneOf', 'anyOf'] as const) {
      for (const nameless of ['', '-']) {
        // `kind` and `meow` inside the variant's `allOf`, beside a plain `dog`.
        const wrapped = { allOf: [variant(nameless, { meow: str })] };
        // And a wrapper whose second member is a union of its own.
        const nested = {
          allOf: [variant(nameless, { meow: str }), { oneOf: [obj({ purr: str }), obj({ hiss: str })] }],
        };
        for (const [label, cat, fields] of [
          ['wrapped', wrapped, ['meow?: string']],
          ['nested', nested, ['meow?: string', 'purr?: string', 'hiss?: string']],
        ] as const) {
          const tag = `${keyword}-${label}-${nameless.length}`;
          const { spec, warnings } = await parse(
            `wrapped-nameless-const-${tag}`,
            specDoc(
              { '/cat-events': getOp('getCatEvent', ref('CatEvent')) },
              { Event: event, CatEvent: { allOf: [ref('Event'), { [keyword]: [cat, dog] }] } },
            ),
          );
          expect(modelOf(spec, 'CatEvent').discriminator, tag).toBeUndefined();
          // `kind`: the enum of both variants' consts (#398).
          expect(fieldsOf(spec, 'CatEvent'), tag).toEqual([
            'id: string',
            'kind?: CatEventKind',
            ...fields,
            'bark?: string',
          ]);
          expect(modelNames(spec).sort(), tag).toEqual(['CatEvent', 'Event']);
          expect(warnings, tag).toEqual([]);
          expectSound(spec, ['Event', 'CatEvent']);
        }
      }
    }
  });

  it('two wrapped variants named alike keep their fields when the union is flattened', async () => {
    const wrap = (kind: string, own: Record<string, SchemaObject>): SchemaObject => ({ allOf: [variant(kind, own)] });
    const { spec, warnings } = await parse(
      'wrapped-alike',
      specDoc(
        {},
        { Event: event, Ab: { allOf: [ref('Event'), { oneOf: [wrap('a-b', { x: str }), wrap('a_b', { y: str })] }] } },
      ),
    );
    expect(modelOf(spec, 'Ab').discriminator).toBeUndefined();
    // `kind`: the enum of both variants' consts (#398).
    expect(fieldsOf(spec, 'Ab')).toEqual(['id: string', 'kind?: AbKind', 'x?: string', 'y?: string']);
    expect(spec.enums.find((e) => e.name === 'AbKind')?.values.map((v) => v.value)).toEqual(['a-b', 'a_b']);
    expect(modelNames(spec).sort()).toEqual(['Ab', 'Event']);
    expect(warnings).toEqual([]);
    expectSound(spec, ['Event', 'Ab']);
  });
});

/**
 * workos/oagen#429: a union the component a `$ref` member names carried
 * (`Pet: { properties: { id }, oneOf: [...] }`) was flattened into the
 * inheriting component (`Dog`) and into no other model: not into `Pet`'s
 * own, whose union beside `properties` was not read, nor into the same
 * `allOf` merged inline as a response body or a field. One reading now:
 * `Pet` is the object and one of the variants, flattened or dispatched as
 * beside an `allOf`, and a merge that names `Pet` reads its union as
 * `Pet`'s model does.
 */
describe('#429', () => {
  const dog: SchemaObject = { allOf: [ref('Pet')], properties: { breed: str } };
  const paths = {
    '/pets': getOp('getPet', ref('Pet')),
    '/dogs': getOp('getDog', ref('Dog')),
    '/dogs/inline': getOp('getDogInline', dog),
    '/owners': getOp('getOwner', ref('Owner')),
  };
  const withPet = (pet: SchemaObject, more: Record<string, SchemaObject> = {}, openapi = '3.1.0') =>
    specDoc(paths, { Pet: pet, Dog: dog, Owner: obj({ dog }), ...more }, { openapi });
  const inherited = ['breed?: string', 'id: string', 'ownerId?: string', 'shelterId?: string'];
  // The OpenAPI version changes no result of these tests. They run for one version.
  const openapis = ['3.1.0'];
  const cases = openapis.flatMap((openapi) =>
    (['oneOf', 'anyOf'] as const).map((keyword) => [openapi, keyword] as const),
  );

  it.each(cases)(
    "the issue's document (OAS %s, %s): the four sites agree, the variants' properties on all of them",
    async (openapi, keyword) => {
      const pet: SchemaObject = {
        type: 'object',
        properties: { id: str },
        required: ['id'],
        [keyword]: [obj({ ownerId: str }), obj({ shelterId: str })],
      };
      const { spec, warnings } = await parse(`issue-${openapi}-${keyword}`, withPet(pet, {}, openapi));
      expect(fieldsOf(spec, 'Pet')).toEqual(['id: string', 'ownerId?: string', 'shelterId?: string']);
      expect(modelOf(spec, 'Pet').discriminator).toBeUndefined();
      expect(modelOf(spec, 'Pet').variants).toBeUndefined();
      expect(fieldsOf(spec, 'Dog')).toEqual(inherited);
      expect(fieldsOf(spec, 'GetDogInlineResponse')).toEqual(inherited);
      expect(fieldsOf(spec, 'OwnerDog')).toEqual(inherited);
      expect(show(opsOf(spec).getDogInline!.response)).toBe('GetDogInlineResponse');
      expect(warnings).toEqual([]);
      expectSound(spec, ['Pet', 'Dog', 'Owner']);
      // The one reading: `Pet` written as `allOf: [{ properties }, { oneOf }]` diffs as nothing.
      const { spec: composed } = await parse(
        `composed-${openapi}-${keyword}`,
        withPet({ allOf: [obj({ id: str }, { required: ['id'] }), { [keyword]: pet[keyword] }] }, {}, openapi),
      );
      expect(diffSpecs(composed, spec).changes).toEqual([]);
    },
  );

  it('a union whose variants pin a const is dispatched by Pet, and left to it by the merges that name Pet', async () => {
    const cat = obj({ kind: { type: 'string', const: 'cat' }, lives: str }, { required: ['kind'] });
    const dogVariant = obj({ kind: { type: 'string', const: 'dog' }, breed: str }, { required: ['kind'] });
    const { spec, warnings } = await parse(
      'dispatched',
      withPet({ type: 'object', properties: { id: str }, required: ['id'], oneOf: [cat, dogVariant] }),
    );
    expect(modelOf(spec, 'Pet').discriminator).toEqual({ property: 'kind', mapping: { cat: 'PetCat', dog: 'PetDog' } });
    expect(fieldsOf(spec, 'Pet')).toEqual(['id: string']);
    expect(fieldsOf(spec, 'PetCat')).toEqual(['id: string', 'kind: "cat"', 'lives?: string']);
    expect(fieldsOf(spec, 'PetDog')).toEqual(['id: string', 'kind: "dog"', 'breed?: string']);
    // `Dog` reads `Pet`'s union as a member's, and dispatches it as before;
    // the inline merges carry the base fields the dispatchers carry.
    expect(modelOf(spec, 'Dog').discriminator).toEqual({ property: 'kind', mapping: { cat: 'DogCat', dog: 'DogDog' } });
    for (const name of ['Dog', 'GetDogInlineResponse', 'OwnerDog']) {
      expect(fieldsOf(spec, name), name).toEqual(['breed?: string', 'id: string']);
    }
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Dog', 'Owner']);

    // With `$ref` variants and the keyword, the mapping names the components.
    const declared = await parse(
      'dispatched-declared',
      withPet(
        {
          type: 'object',
          properties: { id: str },
          required: ['id'],
          oneOf: [ref('Cat'), ref('DogKind')],
          discriminator: { propertyName: 'kind' },
        },
        { Cat: cat, DogKind: dogVariant },
      ),
    );
    expect(modelOf(declared.spec, 'Pet').discriminator).toEqual({
      property: 'kind',
      mapping: { cat: 'Cat', dog: 'DogKind' },
    });
    expect(fieldsOf(declared.spec, 'GetDogInlineResponse')).toEqual(['breed?: string', 'id: string']);
    expect(declared.warnings).toEqual([]);
    expectSound(declared.spec, ['Pet', 'Dog', 'Owner', 'Cat', 'DogKind']);
  });

  it('a union an allOf component dispatches stays its own: a $ref member to it, inline or in a component, carries the base fields', async () => {
    const cat = obj({ kind: { type: 'string', const: 'cat' }, lives: str }, { required: ['kind'] });
    const dogVariant = obj({ kind: { type: 'string', const: 'dog' }, breed: str }, { required: ['kind'] });
    const { spec, warnings } = await parse(
      'inherit-dispatcher',
      withPet(
        { allOf: [ref('Base'), { oneOf: [ref('Cat'), ref('DogKind')] }], discriminator: { propertyName: 'kind' } },
        { Base: obj({ id: str }, { required: ['id'] }), Cat: cat, DogKind: dogVariant },
      ),
    );
    expect(modelOf(spec, 'Pet').discriminator).toEqual({ property: 'kind', mapping: { cat: 'Cat', dog: 'DogKind' } });
    expect(fieldsOf(spec, 'Pet')).toEqual(['id: string']);
    for (const name of ['Dog', 'GetDogInlineResponse', 'OwnerDog']) {
      expect(fieldsOf(spec, name), name).toEqual(['breed?: string', 'id: string']);
      expect(modelOf(spec, name).discriminator, name).toBeUndefined();
    }
    expect(warnings).toEqual([]);
    expectSound(spec, ['Pet', 'Dog', 'Owner', 'Base', 'Cat', 'DogKind']);
  });

  // Review round 1 (Greptile, on #398's pagination check): the override
  // check reads a union exactly when the model carries its fields
  // (`unionCounts`, mirroring `componentUnionDispatches`). `PetMeta`'s
  // const-pinned union is dispatched by a component whose direct `$ref`
  // member names it (above: `Dog` dispatches `Pet`'s), whose variant models
  // carry `has_more`, and left to `PetMeta` by the inline merge, which
  // carries the base fields only; through a lone-`allOf` alias the nested
  // dispatcher stays its own, through a nullable alias it is the member's.
  it.each(openapis)(
    "an endOfIteration behind PetMeta's dispatched union is kept for a component that dispatches it and rejected for a merge that leaves it to PetMeta (OAS %s)",
    async (openapi) => {
      const cursor = obj({ kind: { type: 'string', const: 'cursor' }, has_more: bool, next_after: str });
      const page = obj({ kind: { type: 'string', const: 'page' }, has_more: bool, next_page: int });
      const endOfIteration = { kind: 'hasMore', path: 'meta.has_more' };
      const listPets = (meta: SchemaObject) => ({
        '/pets': {
          get: {
            operationId: 'listPets',
            parameters: [{ name: 'after', in: 'query', schema: str }],
            responses: ok(obj({ data: { type: 'array', items: str }, meta })),
            'x-pagination': { endOfIteration },
          },
        },
      });
      const schemas = {
        PetMeta: { type: 'object', properties: { base: str }, oneOf: [cursor, page] },
        DogMeta: { allOf: [ref('PetMeta')], properties: { trace_id: str } },
        AliasMeta: { allOf: [ref('PetMeta')] },
        ViaAlias: { allOf: [ref('AliasMeta')], properties: { trace_id: str } },
        NullableAlias: { oneOf: [ref('PetMeta'), { type: 'null' }] },
        ViaNullable: { allOf: [ref('NullableAlias')], properties: { trace_id: str } },
      };
      const names = Object.keys(schemas);
      for (const name of ['DogMeta', 'ViaNullable']) {
        const { spec, warnings } = await parse(
          `kept-${name}-${openapi}`,
          specDoc(listPets(ref(name)), schemas, { openapi }),
        );
        expect(opsOf(spec).listPets!.pagination?.endOfIteration, name).toEqual(endOfIteration);
        expect(modelOf(spec, name).discriminator?.property, name).toBe('kind');
        expect(warnings, name).toEqual([]);
        expectSound(spec, names);
      }
      const rejected = [
        ['inline', { allOf: [ref('PetMeta'), obj({ trace_id: str })] } as SchemaObject, 'Meta'],
        ['ViaAlias', ref('ViaAlias'), 'ViaAlias'],
      ] as const;
      for (const [label, meta, model] of rejected) {
        const { spec, warnings } = await parse(
          `rejected-${label}-${openapi}`,
          specDoc(listPets(meta), schemas, { openapi }),
        );
        expect(opsOf(spec).listPets!.pagination?.endOfIteration, label).toBeUndefined();
        expect(warnings, label).toEqual([
          expect.stringContaining('endOfIteration path "meta.has_more" does not resolve to a field'),
        ]);
        expect([...fieldsOf(spec, model)].sort(), label).toEqual(['base?: string', 'trace_id?: string']);
        expect(modelOf(spec, model).discriminator, label).toBeUndefined();
      }
    },
  );
});
