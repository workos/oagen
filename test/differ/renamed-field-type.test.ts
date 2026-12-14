/**
 * Issue #867: `diffFields` compared the two types of a field by name
 * (`typeRefsEqual`). A field typed by a model that only had a new name was
 * thus a breaking `field-type-changed`. The `model-removed` and the
 * `model-added` beside it already reported the rename (one `model-renamed`
 * since #868). A body moved to such a model is not a retype (`sameShape`,
 * #758).
 *
 * `diffFields` now reads a field type through to its shape
 * (`renamedFieldType`). The same shape with a different name is an
 * additive `field-type-changed`, and its `details` name the two types.
 * The limits of the two types are compared level by level, as for a type
 * that kept its name.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffFields, diffModels } from '../../src/differ/models.js';
import { documentTypes, renamedFieldType, type DocumentShapes } from '../../src/differ/shapes.js';
import type { Change, DiffConfig, DiffReport, FieldChange } from '../../src/differ/types.js';
import { diffCommand } from '../../src/cli/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import type { Enum, Field, Model, TypeRef, UnionType } from '../../src/ir/types.js';

const OPENAPI_VERSIONS = ['3.1.0', '3.0.3'] as const;

type Schema = Record<string, unknown>;
type Schemas = Record<string, Schema>;

let dir: string | undefined;
let written = 0;
afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

/** Writes an OpenAPI document to this file's temp dir and returns its path. */
async function writeSpec(doc: unknown): Promise<string> {
  dir ??= await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-867-'));
  const file = path.join(dir, `${written++}.json`);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** `diffSpecs` over two documents, with the parser's warnings silenced. */
async function diffDocuments(oldDoc: unknown, newDoc: unknown): Promise<DiffReport> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return diffSpecs(await parseSpec(await writeSpec(oldDoc)), await parseSpec(await writeSpec(newDoc)));
  } finally {
    warn.mockRestore();
  }
}

/** The exit code `oagen diff` ends with for the two documents, under the `diff` section when one is given. */
async function exitCodeOf(oldDoc: unknown, newDoc: unknown, diff?: DiffConfig): Promise<number> {
  const [oldPath, newPath] = [await writeSpec(oldDoc), await writeSpec(newDoc)];
  const silenced = (['warn', 'log', 'error'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  try {
    const error = (await diffCommand({ old: oldPath, new: newPath, diff }).catch((e: unknown) => e)) as {
      exitCode: number;
    };
    return error.exitCode;
  } finally {
    for (const spy of silenced) spy.mockRestore();
  }
}

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const string: Schema = { type: 'string' };
const object = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
});
const json = (schema: Schema) => ({ content: { 'application/json': { schema } } });
const getPet = {
  '/pets/{petId}': {
    get: {
      operationId: 'getPet',
      parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
      responses: { '200': { description: 'OK', ...json(ref('Pet')) } },
    },
  },
};
/** Makes `Pet` a request body too, so its limits get the rules of a request-facing model. */
const createPet = {
  '/pets': {
    post: {
      operationId: 'createPet',
      requestBody: { required: true, ...json(ref('Pet')) },
      responses: { '204': { description: 'No Content' } },
    },
  },
};
const document = (openapi: string, schemas: Schemas, paths: Schema = getPet) => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths,
  components: { schemas },
});

/** The issue's `owner`, and a `Pet` whose `owner` (or `key`) is `schema`. */
const owner = object({ name: string });
const pet = (schema: Schema, key = 'owner'): Schema => object({ id: string, [key]: schema });

type Modified = Extract<Change, { kind: 'model-modified' }>;
const modified = ({ changes }: DiffReport, name: string): Modified | undefined =>
  changes.find((change): change is Modified => change.kind === 'model-modified' && change.name === name);
/** The field entries that the report has for `Pet`. */
const petFields = (report: DiffReport): FieldChange[] => modified(report, 'Pet')?.fieldChanges ?? [];
/** Every change but a `model-modified`, as `kind name`, sorted. A rename is `kind oldName → newName` (#868). */
const others = ({ changes }: DiffReport): string[] =>
  changes
    .filter((change) => change.kind !== 'model-modified')
    .map((change) => {
      if ('oldName' in change) return `${change.kind} ${change.oldName} → ${change.newName}`;
      return `${change.kind} ${'name' in change ? change.name : ''}`;
    })
    .sort();
const renamed = (fieldName: string, from: string, to: string): FieldChange => ({
  kind: 'field-type-changed',
  fieldName,
  classification: 'additive',
  details: `type renamed from ${from} to ${to}`,
});
const retyped = (fieldName: string): FieldChange => ({
  kind: 'field-type-changed',
  fieldName,
  classification: 'breaking',
  details: 'type changed',
});

describe.each(OPENAPI_VERSIONS)('a field typed by a model that was only renamed (#867, OpenAPI %s)', (openapi) => {
  // The issue's three documents.
  const inline = document(openapi, { Pet: pet(owner) });
  const component = document(openapi, { Pet: pet(ref('Owner')), Owner: owner });
  const renamedDoc = document(openapi, { Pet: pet(ref('PetOwner')), PetOwner: owner });

  it.each([
    ['a component renamed', component, renamedDoc, 'Owner', 'PetOwner'],
    ['a component renamed back', renamedDoc, component, 'PetOwner', 'Owner'],
    ['an inline object moved to a component', inline, component, 'PetOwner', 'Owner'],
    ['a component moved back inline', component, inline, 'Owner', 'PetOwner'],
  ])('%s is an additive field-type-changed beside the rename', async (_label, before, after, from, to) => {
    const report = await diffDocuments(before, after);
    expect(modified(report, 'Pet')).toEqual({
      kind: 'model-modified',
      name: 'Pet',
      fieldChanges: [renamed('owner', from, to)],
      deprecatedChanged: false,
      classification: 'additive',
    });
    // The change beside it reports the rename one time (one `model-renamed` since #868).
    expect(others(report)).toEqual([`model-renamed ${from} → ${to}`]);
    expect(report.summary.breaking).toBe(1);
    expect(await exitCodeOf(before, after)).toBe(2);
  });

  it('is approved by one diff.allow entry for the model-renamed', async () => {
    const allow = [
      { kind: 'model-renamed' as const, oldName: 'Owner', newName: 'PetOwner', reason: 'Renamed to PetOwner.' },
    ];
    expect(await exitCodeOf(component, renamedDoc, { allow })).toBe(1);
    expect(await exitCodeOf(component, inline, { allow })).toBe(1);
    // Without an entry, only the rename stays open.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const open = diffSpecs(await parseSpec(await writeSpec(component)), await parseSpec(await writeSpec(renamedDoc)), {
      allow: [],
    });
    warn.mockRestore();
    expect(open.summary).toMatchObject({ breaking: 1, unapprovedBreaking: 1 });
    expect(open.changes.filter((change) => change.approval).map((change) => change.approval?.entry)).toEqual([
      { kind: 'model-renamed', oldName: 'Owner', newName: 'PetOwner' },
    ]);
  });

  it('reads the renamed model under the same wrapper on both sides', async () => {
    const wrappers: Array<[wrap: (inner: Schema) => Schema, label: (name: string) => string]> = [
      [(inner) => ({ type: 'array', items: inner }), (name) => `array<${name}>`],
      [(inner) => ({ type: 'array', items: { type: 'array', items: inner } }), (name) => `array<array<${name}>>`],
      [(inner) => ({ type: 'object', additionalProperties: inner }), (name) => `map<${name}>`],
      [(inner) => ({ oneOf: [inner, string] }), (name) => `union<${name}|string>`],
      [(inner) => ({ type: 'array', items: { anyOf: [string, inner] } }), (name) => `array<union<string|${name}>>`],
    ];
    if (openapi === '3.1.0') {
      wrappers.push([(inner) => ({ oneOf: [inner, { type: 'null' }] }), (name) => `nullable<${name}>`]);
    }
    for (const [wrap, label] of wrappers) {
      const before = document(openapi, { Pet: pet(wrap(ref('Owner'))), Owner: owner });
      const after = document(openapi, { Pet: pet(wrap(ref('PetOwner'))), PetOwner: owner });
      expect(petFields(await diffDocuments(before, after))).toEqual([
        renamed('owner', label('Owner'), label('PetOwner')),
      ]);
      expect(petFields(await diffDocuments(after, before))).toEqual([
        renamed('owner', label('PetOwner'), label('Owner')),
      ]);
    }
  });

  it('reads an enum that was only renamed the same way', async () => {
    const status: Schema = { type: 'string', enum: ['active', 'gone'] };
    const inlineEnum = document(openapi, { Pet: pet(status, 'status') });
    const before = document(openapi, { Pet: pet(ref('Status'), 'status'), Status: status });
    const after = document(openapi, { Pet: pet(ref('PetStatus'), 'status'), PetStatus: status });
    const report = await diffDocuments(before, after);
    expect(petFields(report)).toEqual([renamed('status', 'Status', 'PetStatus')]);
    expect(others(report)).toEqual(['enum-renamed Status → PetStatus']);
    expect(petFields(await diffDocuments(inlineEnum, before))).toEqual([renamed('status', 'PetStatus', 'Status')]);
    // An enum that also changed is a different type.
    const widened = document(openapi, {
      Pet: pet(ref('PetStatus'), 'status'),
      PetStatus: { type: 'string', enum: ['active', 'gone', 'lost'] },
    });
    expect(petFields(await diffDocuments(before, widened))).toEqual([retyped('status')]);
  });

  it('reads through the models a renamed model names', async () => {
    const address = object({ city: string });
    const before = document(openapi, {
      Pet: pet(ref('Owner')),
      Owner: object({ name: string, address: ref('Address') }),
      Address: address,
    });
    // Only the nested model has a new name. `Owner` reports it, and `Pet` has no change.
    const nested = await diffDocuments(
      before,
      document(openapi, {
        Pet: pet(ref('Owner')),
        Owner: object({ name: string, address: ref('Location') }),
        Location: address,
      }),
    );
    expect(modified(nested, 'Pet')).toBeUndefined();
    expect(modified(nested, 'Owner')?.fieldChanges).toEqual([renamed('address', 'Address', 'Location')]);
    // Both models have a new name. `Pet.owner` is still the same shape.
    const both = await diffDocuments(
      before,
      document(openapi, {
        Pet: pet(ref('PetOwner')),
        PetOwner: object({ name: string, address: ref('Location') }),
        Location: address,
      }),
    );
    expect(petFields(both)).toEqual([renamed('owner', 'Owner', 'PetOwner')]);
    expect(others(both)).toEqual(['model-renamed Address → Location', 'model-renamed Owner → PetOwner']);
  });

  it('terminates on a renamed model that names itself', async () => {
    const node = (name: string): Schema => object({ id: string, next: ref(name) }, ['id']);
    const before = document(openapi, { Pet: pet(ref('Node'), 'node'), Node: node('Node') });
    const after = document(openapi, { Pet: pet(ref('Item'), 'node'), Item: node('Item') });
    expect(petFields(await diffDocuments(before, after))).toEqual([renamed('node', 'Node', 'Item')]);
  });

  it('keeps a model that changed beside its rename a breaking retype', async () => {
    const before = document(openapi, { Pet: pet(ref('Owner')), Owner: owner });
    const changed: Array<[string, Schema]> = [
      ['a field added', object({ name: string, tag: string }, ['name'])],
      ['a field retyped', object({ name: { type: 'integer' } })],
      ['a field made optional', object({ name: string }, [])],
      ['a limit added to a field', object({ name: { type: 'string', maxLength: 5 } })],
      ['a field made read-only', object({ name: { type: 'string', readOnly: true } })],
      ['the model deprecated', { ...owner, deprecated: true }],
    ];
    for (const [label, schema] of changed) {
      const after = document(openapi, { Pet: pet(ref('PetOwner')), PetOwner: schema });
      expect(petFields(await diffDocuments(before, after)), label).toEqual([retyped('owner')]);
      expect(petFields(await diffDocuments(after, before)), label).toEqual([retyped('owner')]);
    }
  });

  it('keeps a type that changed around the renamed model a breaking retype', async () => {
    const around: Array<[string, Schema, Schema]> = [
      ['a wrapper added', ref('Owner'), { type: 'array', items: ref('PetOwner') }],
      [
        'a wrapper exchanged',
        { type: 'array', items: ref('Owner') },
        { type: 'object', additionalProperties: ref('PetOwner') },
      ],
      ['a composition keyword changed', { anyOf: [ref('Owner'), string] }, { oneOf: [ref('PetOwner'), string] }],
      [
        'a variant added beside the rename',
        { oneOf: [ref('Owner'), string] },
        { oneOf: [ref('PetOwner'), string, { type: 'integer' }] },
      ],
      ['variants in another order', { oneOf: [ref('Owner'), string] }, { oneOf: [string, ref('PetOwner')] }],
    ];
    for (const [label, oldType, newType] of around) {
      const before = document(openapi, { Pet: pet(oldType), Owner: owner });
      const after = document(openapi, { Pet: pet(newType), PetOwner: owner });
      expect(petFields(await diffDocuments(before, after)), label).toEqual([retyped('owner')]);
    }
  });

  // #390: two names that both documents declare are not a rename.
  it('keeps a field moved between two models both documents declare a breaking retype', async () => {
    const other = (name: string): Schema => object({ a: ref(name) });
    const before = document(openapi, { Pet: pet(ref('Owner')), Owner: owner, OwnerCopy: owner, Other: other('Owner') });
    const after = document(openapi, {
      Pet: pet(ref('OwnerCopy')),
      Owner: owner,
      OwnerCopy: owner,
      Other: other('Owner'),
    });
    const report = await diffDocuments(before, after);
    expect(petFields(report)).toEqual([retyped('owner')]);
    expect(others(report)).toEqual([]);
    // Two models that exchange their definitions are not a rename.
    const tag = object({ tag: string });
    const exchanged = await diffDocuments(
      document(openapi, { Pet: object({ id: string, owner: ref('Owner'), tag: ref('Tag') }), Owner: owner, Tag: tag }),
      document(openapi, { Pet: object({ id: string, owner: ref('Tag'), tag: ref('Owner') }), Owner: tag, Tag: owner }),
    );
    expect(petFields(exchanged)).toEqual([retyped('owner'), retyped('tag')]);
  });

  // The guard is the guard of `sameShape`. It passes when the old document
  // does not have the new name, or the new document does not have the old name.
  it('reads a new model of the same shape as the type the field had, as a body moved to one is', async () => {
    const other = object({ a: ref('Owner') });
    const before = document(openapi, { Pet: pet(ref('Owner')), Owner: owner, Other: other });
    const after = document(openapi, { Pet: pet(ref('PetOwner')), Owner: owner, PetOwner: owner, Other: other });
    const forward = await diffDocuments(before, after);
    expect(petFields(forward)).toEqual([renamed('owner', 'Owner', 'PetOwner')]);
    expect(others(forward)).toEqual(['model-added PetOwner']);
    expect(await exitCodeOf(before, after)).toBe(1);
    const back = await diffDocuments(after, before);
    expect(petFields(back)).toEqual([renamed('owner', 'PetOwner', 'Owner')]);
    expect(others(back)).toEqual(['model-removed PetOwner']);
    expect(await exitCodeOf(after, before)).toBe(2);
  });

  // #683 pins this for a nested model that gets a numbered name.
  it('reads a rename when another model takes the old name', async () => {
    const before = document(openapi, { Pet: pet(ref('Owner')), Owner: owner });
    const after = document(openapi, { Pet: pet(ref('PetOwner')), PetOwner: owner, Owner: object({ tag: string }) });
    const report = await diffDocuments(before, after);
    expect(petFields(report)).toEqual([renamed('owner', 'Owner', 'PetOwner')]);
    expect(others(report)).toEqual(['model-added PetOwner']);
    // The model that now has the old name reports its own change.
    expect(modified(report, 'Owner')).toMatchObject({
      classification: 'breaking',
      fieldChanges: [
        { kind: 'field-added', fieldName: 'tag' },
        { kind: 'field-removed', fieldName: 'name', classification: 'breaking' },
      ],
    });
    expect(await exitCodeOf(before, after)).toBe(2);
  });

  it('reports what else changed about the field beside the rename', async () => {
    const before = document(openapi, { Pet: pet(ref('Owner')), Owner: owner });
    const optional = document(openapi, {
      Pet: object({ id: string, owner: ref('PetOwner') }, ['id']),
      PetOwner: owner,
    });
    expect(petFields(await diffDocuments(before, optional))).toEqual([
      renamed('owner', 'Owner', 'PetOwner'),
      {
        kind: 'field-required-changed',
        fieldName: 'owner',
        classification: 'additive',
        details: 'required → optional',
      },
    ]);
    // A field made required is breaking, and so is the model.
    const report = await diffDocuments(optional, before);
    expect(petFields(report)).toEqual([
      renamed('owner', 'PetOwner', 'Owner'),
      {
        kind: 'field-required-changed',
        fieldName: 'owner',
        classification: 'breaking',
        details: 'optional → required',
      },
    ]);
    expect(modified(report, 'Pet')?.classification).toBe('breaking');
  });

  describe('limits beside the rename', () => {
    /** Each row is a field type around `inner` with `limits` at one level, and the `details` path of that level. */
    const sites: Array<[label: string, path: string, type: (inner: Schema, limits: Schema) => Schema]> = [
      ['the field', '', (inner, limits) => ({ type: 'array', items: inner, ...limits })],
      [
        "a map's values",
        'valueType.',
        (inner, limits) => ({ type: 'object', additionalProperties: { type: 'array', items: inner, ...limits } }),
      ],
      // `pairVariants` pairs by name, so it does not pair this variant.
      [
        'a variant that holds the renamed model',
        'variants[0].',
        (inner, limits) => ({ oneOf: [{ type: 'array', items: inner, ...limits }, string] }),
      ],
      [
        'a variant beside the renamed model',
        'variants[1].',
        (inner, limits) => ({ oneOf: [inner, { type: 'array', items: string, ...limits }] }),
      ],
    ];
    const constraints = (report: DiffReport): FieldChange[] =>
      petFields(report).filter((change) => change.kind === 'field-constraints-changed');

    it.each(sites)('are reported on %s as on a type that kept its name', async (_label, at, type) => {
      for (const [paths, breaking] of [
        [getPet, false],
        [{ ...getPet, ...createPet }, true],
      ] as const) {
        const before = document(openapi, { Pet: pet(type(ref('Owner'), { maxItems: 10 })), Owner: owner }, paths);
        const inPlace = document(openapi, { Pet: pet(type(ref('Owner'), { maxItems: 5 })), Owner: owner }, paths);
        const moved = document(openapi, { Pet: pet(type(ref('PetOwner'), { maxItems: 5 })), PetOwner: owner }, paths);
        const tightened = await diffDocuments(before, moved);
        expect(constraints(tightened)).toEqual(constraints(await diffDocuments(before, inPlace)));
        expect(constraints(tightened)).toMatchObject([
          {
            classification: breaking ? 'breaking' : 'additive',
            details: `${at}maxItems 10 → 5${breaking ? '' : '; tightened on a response-only model'}`,
          },
        ]);
        expect(petFields(tightened)[0]).toMatchObject({ kind: 'field-type-changed', classification: 'additive' });
        expect(modified(tightened, 'Pet')?.classification).toBe(breaking ? 'breaking' : 'additive');
        // A loosened limit is additive on each side, as for an edit in place.
        const loosened = await diffDocuments(moved, before);
        expect(constraints(loosened)).toEqual(constraints(await diffDocuments(inPlace, before)));
        expect(constraints(loosened)).toMatchObject([{ classification: 'additive', details: `${at}maxItems 5 → 10` }]);
      }
    });

    it('are not reported for two variants of one type that changed places', async () => {
      const union = (inner: Schema, first: number, second: number): Schema => ({
        anyOf: [inner, { type: 'string', maxLength: first }, { type: 'string', maxLength: second }],
      });
      const paths = { ...getPet, ...createPet };
      const before = document(openapi, { Pet: pet(union(ref('Owner'), 10, 5)), Owner: owner }, paths);
      const inPlace = document(openapi, { Pet: pet(union(ref('Owner'), 5, 10)), Owner: owner }, paths);
      const moved = document(openapi, { Pet: pet(union(ref('PetOwner'), 5, 10)), PetOwner: owner }, paths);
      expect(petFields(await diffDocuments(before, inPlace))).toEqual([]);
      expect(petFields(await diffDocuments(before, moved))).toEqual([
        renamed('owner', 'union<Owner|string|string>', 'union<PetOwner|string|string>'),
      ]);
    });

    // Greptile, #887 review round 1: `[10, 5]` → `[5, 20]` keeps `5` and only loosens `10`.
    it('pair two variants of one type as on a type that kept its name', async () => {
      const union = (inner: Schema, first: number, second: number): Schema => ({
        anyOf: [inner, { type: 'string', maxLength: first }, { type: 'string', maxLength: second }],
      });
      const paths = { ...getPet, ...createPet };
      const kept = (first: number, second: number) =>
        document(openapi, { Pet: pet(union(ref('Owner'), first, second)), Owner: owner }, paths);
      const moved = (first: number, second: number) =>
        document(openapi, { Pet: pet(union(ref('PetOwner'), first, second)), PetOwner: owner }, paths);
      const example = await diffDocuments(kept(10, 5), moved(5, 20));
      expect(petFields(example)).toEqual([
        renamed('owner', 'union<Owner|string|string>', 'union<PetOwner|string|string>'),
        {
          kind: 'field-constraints-changed',
          fieldName: 'owner',
          classification: 'additive',
          details: 'variants[2].maxLength 10 → 20',
        },
      ]);
      expect(modified(example, 'Pet')?.classification).toBe('additive');
      // Each pair of limits to each pair of limits: the entries are the entries of the edit in place.
      const limits = [5, 10, 20];
      const pairs = limits.flatMap((first) => limits.map((second) => [first, second] as const));
      for (const [a, b] of pairs) {
        for (const [c, d] of pairs) {
          const inPlace = await diffDocuments(kept(a, b), kept(c, d));
          const beside = await diffDocuments(kept(a, b), moved(c, d));
          expect(constraints(beside), `[${a}, ${b}] → [${c}, ${d}]`).toEqual(constraints(inPlace));
        }
      }
    });
  });

  it('reads a list envelope field the same way', async () => {
    const list = (meta: string, schema: Schema) => ({
      openapi,
      info: { title: 'Repro', version: '1.0.0' },
      paths: {
        '/pets': {
          get: {
            operationId: 'listPets',
            parameters: [{ name: 'after', in: 'query', schema: string }],
            responses: {
              '200': {
                description: 'OK',
                ...json(object({ data: { type: 'array', items: ref('Pet') }, list_metadata: ref(meta) })),
              },
            },
          },
        },
      },
      components: { schemas: { Pet: object({ id: string }), [meta]: schema } },
    });
    const metadata = object({ after: string }, []);
    const envelope = async (before: unknown, after: unknown) => {
      const report = await diffDocuments(before, after);
      const change = report.changes.find((candidate) => candidate.kind === 'operation-modified');
      return change?.kind === 'operation-modified'
        ? { classification: change.classification, entries: change.envelopeFieldChanges }
        : undefined;
    };
    const before = list('ListMetadata', metadata);
    expect(await envelope(before, list('Pagination', metadata))).toEqual({
      classification: 'additive',
      entries: [renamed('list_metadata', 'ListMetadata', 'Pagination')],
    });
    expect(await envelope(before, list('Pagination', object({ after: string, before: string }, [])))).toEqual({
      classification: 'breaking',
      entries: [retyped('list_metadata')],
    });
  });
});

describe('renamedFieldType and diffFields on hand-built IR (#867)', () => {
  const model = (name: string, fields: Field[], extra: Partial<Model> = {}): Model => ({ name, fields, ...extra });
  const field = (name: string, type: TypeRef): Field => ({ name, type, required: true });
  const text: TypeRef = { kind: 'primitive', type: 'string' };
  const named = (name: string): TypeRef => ({ kind: 'model', name });
  const shapesOf = (oldModels: Model[], newModels: Model[], enums: Enum[] = []): DocumentShapes => ({
    old: documentTypes({ models: oldModels, enums }),
    new: documentTypes({ models: newModels, enums }),
  });
  const ownerFields = [field('name', text)];
  const oldModels = [model('Pet', [field('owner', named('Owner'))]), model('Owner', ownerFields)];
  const newModels = [model('Pet', [field('owner', named('PetOwner'))]), model('PetOwner', ownerFields)];
  const shapes = shapesOf(oldModels, newModels);

  it('compares by name alone without the documents, as before', () => {
    expect(renamedFieldType(named('Owner'), named('PetOwner'))).toBe(false);
    expect(diffFields(oldModels[0], newModels[0])).toEqual([
      { kind: 'field-type-changed', fieldName: 'owner', classification: 'breaking', details: 'type changed' },
    ]);
    expect(diffModels(oldModels, newModels).find((change) => change.kind === 'model-modified')).toMatchObject({
      classification: 'breaking',
    });
    expect(diffFields(oldModels[0], newModels[0], 'unknown', shapes)).toEqual([
      {
        kind: 'field-type-changed',
        fieldName: 'owner',
        classification: 'additive',
        details: 'type renamed from Owner to PetOwner',
      },
    ]);
  });

  it('is no rename for a type that kept its name, or for a name a document lacks', () => {
    expect(renamedFieldType(named('Owner'), named('Owner'), shapes)).toBe(false);
    expect(renamedFieldType(text, text, shapes)).toBe(false);
    expect(renamedFieldType(named('Owner'), named('Missing'), shapes)).toBe(false);
    expect(renamedFieldType(named('Missing'), named('PetOwner'), shapes)).toBe(false);
    expect(renamedFieldType(named('Owner'), text, shapes)).toBe(false);
  });

  it('is a rename for the same shape with a different name, whatever limits the two types carry', () => {
    const short: TypeRef = { kind: 'primitive', type: 'string', constraints: { maxLength: 5 } };
    const long: TypeRef = { kind: 'primitive', type: 'string', constraints: { maxLength: 10 } };
    const oldType: UnionType = { kind: 'union', variants: [named('Owner'), long, short], compositionKind: 'anyOf' };
    const newType: UnionType = { kind: 'union', variants: [named('PetOwner'), short, long], compositionKind: 'anyOf' };
    expect(renamedFieldType(named('Owner'), named('PetOwner'), shapes)).toBe(true);
    expect(renamedFieldType(oldType, newType, shapes)).toBe(true);
    // A different composition keyword is a different type.
    expect(renamedFieldType(oldType, { ...newType, compositionKind: 'oneOf' }, shapes)).toBe(false);
  });

  it('pairs two variants that are one shape when their limits are compared', () => {
    // `pairVariants` pairs by name, so it needs the test of the caller for `array<Owner>`.
    const list = (name: string, maxItems: number): TypeRef => ({
      kind: 'array',
      items: named(name),
      constraints: { maxItems },
    });
    const union = (variant: TypeRef): TypeRef => ({
      kind: 'union',
      variants: [variant, text],
      compositionKind: 'oneOf',
    });
    const before = model('Pet', [field('owners', union(list('Owner', 10)))]);
    const after = model('Pet', [field('owners', union(list('PetOwner', 5)))]);
    expect(diffFields(before, after, 'request', shapes)).toEqual([
      {
        kind: 'field-type-changed',
        fieldName: 'owners',
        classification: 'additive',
        details: 'type renamed from union<array<Owner>|string> to union<array<PetOwner>|string>',
      },
      {
        kind: 'field-constraints-changed',
        fieldName: 'owners',
        classification: 'breaking',
        details: 'variants[0].maxItems 10 → 5',
      },
    ]);
  });

  it('names no types when only a discriminator mapping names the renamed model', () => {
    const union = (extra: string): TypeRef => ({
      kind: 'union',
      variants: [named('Cat'), named('Dog')],
      discriminator: { property: 'kind', mapping: { cat: 'Cat', dog: 'Dog', other: extra } },
    });
    const kinds = [model('Cat', [field('kind', text)]), model('Dog', [field('kind', text)])];
    const before = [model('Pet', [field('kind', union('Extra'))]), ...kinds, model('Extra', ownerFields)];
    const after = [model('Pet', [field('kind', union('Other'))]), ...kinds, model('Other', ownerFields)];
    expect(diffFields(before[0], after[0], 'unknown', shapesOf(before, after))).toEqual([
      { kind: 'field-type-changed', fieldName: 'kind', classification: 'additive', details: 'type renamed' },
    ]);
  });
});
