import { describe, it, expect } from 'vitest';
import { detectStaleSymbols } from '../../src/compat/staleness.js';
import type { StalenessDocument } from '../../src/compat/staleness.js';
import { nodeHints } from '../../src/compat/language-hints.js';
import type { ApiSurface, OverlayLookup } from '../../src/compat/types.js';
import type { OperationResolution } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';
import type { ApiSpec, Field, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';

// Follow-up of #821. The staleness check of `verify --public-client` reads
// two scope specs: the types that the public-client SDK of each spec holds.
// A symbol that left the public-client surface is stale, and the document
// can still have it. The message said `is no longer defined in the OpenAPI
// spec` for such a symbol. With the document, the message says which of the
// two cases it is.

const GONE = 'is no longer defined in the OpenAPI spec';
const OFF_SURFACE = 'is in the OpenAPI spec, but it is not on the public-client surface';
const NO_READER = 'is in the OpenAPI spec, but no operation reads it';

const str: TypeRef = { kind: 'primitive', type: 'string' };
const modelRef = (name: string): TypeRef => ({ kind: 'model', name });
const enumRef = (name: string): TypeRef => ({ kind: 'enum', name });
const field = (name: string, type: TypeRef = str): Field => ({ name, type, required: true });
const model = (name: string, ...fields: Field[]): Model => ({ name, fields });
const anEnum = (name: string, ...values: string[]) => ({ name, values: values.map((v) => ({ name: v, value: v })) });
const op = (name: string, path: string, response: TypeRef = str, httpMethod: Operation['httpMethod'] = 'get') =>
  ({
    name,
    httpMethod,
    path,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response,
    errors: [],
    injectIdempotencyKey: false,
  }) as Operation;
const service = (name: string, ...operations: Operation[]): Service => ({ name, operations });
const spec = (parts: Partial<ApiSpec>): ApiSpec => ({
  name: 'Test API',
  version: '1.0.0',
  baseUrl: 'https://api.test.com',
  models: [],
  enums: [],
  services: [],
  sdk: defaultSdkBehavior(),
  ...parts,
});

const iface = (name: string, ...fields: string[]) => ({
  name,
  fields: Object.fromEntries(fields.map((f) => [f, { name: f, type: 'string', optional: false }])),
  extends: [],
});
const cls = (name: string, ...methods: string[]) => ({
  name,
  methods: Object.fromEntries(methods.map((m) => [m, [{ name: m, params: [], returnType: 'void', async: true }]])),
  properties: {},
  constructorParams: [],
});
const surface = (parts: Partial<ApiSurface>): ApiSurface => ({
  language: 'node',
  extractedFrom: '/test',
  extractedAt: '2024-01-01T00:00:00Z',
  classes: {},
  interfaces: {},
  typeAliases: {},
  enums: {},
  exports: {},
  ...parts,
});

// The document of the two versions. `Pets` is public in the two. In the old
// version, each symbol of `Admin` is public too.
const owner = model('Owner', field('id'), field('kind', enumRef('OwnerKind')));
const pet = model('Pet', field('id'), field('status'));
const ownerKind = anEnum('OwnerKind', 'person', 'company');
const listPets = op('listPets', '/pets', modelRef('Pet'));
const deletePet = op('deletePet', '/pets/{id}', str, 'delete');
const listOwners = op('listOwners', '/admin/owners', modelRef('Owner'));

/** The spec that a public-client SDK of the old version holds: each symbol. */
const oldScope = spec({
  models: [pet, owner],
  enums: [ownerKind],
  services: [service('Pets', listPets, deletePet), service('Admin', listOwners)],
});
/** The new scope: `Admin`, `Owner`, `OwnerKind`, `Pets.deletePet` and `Pet.status` are not there. */
const newScope = spec({ models: [model('Pet', field('id'))], services: [service('Pets', listPets)] });
/** A baseline that holds each symbol of the old scope, once for each kind of symbol. */
const baseline = surface({
  classes: { Pets: cls('Pets', 'listPets', 'deletePet'), Admin: cls('Admin', 'listOwners') },
  interfaces: { Pet: iface('Pet', 'id', 'status'), Owner: iface('Owner', 'id', 'kind') },
  typeAliases: { OwnerKind: { name: 'OwnerKind', value: "'person' | 'company'" } },
  enums: { OwnerKind: { name: 'OwnerKind', members: { person: 'person', company: 'company' } } },
});

/** Each stale symbol as `symbolPath: message`. */
const messages = (document?: StalenessDocument, newSpec: ApiSpec = newScope): string[] =>
  detectStaleSymbols(baseline, oldScope, newSpec, nodeHints, undefined, undefined, document).map((v) => v.message);

describe('detectStaleSymbols with the document (follow-up of #821)', () => {
  describe('the public-client surface of the document', () => {
    it('says that a symbol is not on the surface when the document has it', () => {
      // The new document is the old one. Each stale symbol only left the surface.
      expect(messages({ spec: oldScope, publicClient: true })).toEqual([
        `Class \`Admin\` ${OFF_SURFACE}`,
        `Interface \`Owner\` ${OFF_SURFACE}`,
        `Type alias \`OwnerKind\` ${OFF_SURFACE}`,
        `Enum \`OwnerKind\` ${OFF_SURFACE}`,
        `Field \`Pet.status\` ${OFF_SURFACE}`,
        `Method \`Pets.deletePet\` ${OFF_SURFACE}`,
      ]);
    });

    it('keeps the message of before when the document does not have the symbol', () => {
      // The new document is the new scope: each stale symbol left the spec.
      expect(messages({ spec: newScope, publicClient: true })).toEqual([
        `Class \`Admin\` ${GONE}`,
        `Interface \`Owner\` ${GONE}`,
        `Type alias \`OwnerKind\` ${GONE}`,
        `Enum \`OwnerKind\` ${GONE}`,
        `Field \`Pet.status\` ${GONE}`,
        `Method \`Pets.deletePet\` ${GONE}`,
      ]);
    });

    it('decides for each symbol by itself', () => {
      // The document keeps `Owner`, with no operation that reads it, and
      // `DELETE /pets/{id}`. It does not keep the `Admin` service, the enum
      // and `Pet.status`.
      const document = spec({
        models: [model('Pet', field('id')), model('Owner', field('id'))],
        services: [service('Pets', listPets, deletePet)],
      });
      expect(messages({ spec: document, publicClient: true })).toEqual([
        `Class \`Admin\` ${GONE}`,
        `Interface \`Owner\` ${OFF_SURFACE}`,
        `Type alias \`OwnerKind\` ${GONE}`,
        `Enum \`OwnerKind\` ${GONE}`,
        `Field \`Pet.status\` ${GONE}`,
        `Method \`Pets.deletePet\` ${OFF_SURFACE}`,
      ]);
    });

    it('sets the candidate of the violation to the cause', () => {
      const candidates = (document?: StalenessDocument) =>
        Object.fromEntries(
          detectStaleSymbols(baseline, oldScope, newScope, nodeHints, undefined, undefined, document).map((v) => [
            v.message.split(' ')[0] + ' ' + v.symbolPath,
            v.candidate,
          ]),
        );
      expect(candidates({ spec: oldScope, publicClient: true })).toEqual({
        'Class Admin': '(not on the public-client surface)',
        'Interface Owner': '(not on the public-client surface)',
        'Type OwnerKind': '(not on the public-client surface)',
        'Enum OwnerKind': '(not on the public-client surface)',
        'Field Pet.status': '(not on the public-client surface)',
        'Method Pets.deletePet': '(not on the public-client surface)',
      });
      expect(new Set(Object.values(candidates({ spec: newScope, publicClient: true })))).toEqual(
        new Set(['(removed from spec)']),
      );
      expect(new Set(Object.values(candidates()))).toEqual(new Set(['(removed from spec)']));
    });

    it('reads a derived name of a model of the document', () => {
      // `nodeHints` derives `PetResponse` and `SerializedPet` from `Pet`.
      const derived = nodeHints.derivedModelNames('Owner');
      expect(derived.length).toBeGreaterThan(0);
      const live = surface({ interfaces: Object.fromEntries(derived.map((name) => [name, iface(name, 'id')])) });
      const stale = (document: StalenessDocument) =>
        detectStaleSymbols(live, oldScope, newScope, nodeHints, undefined, undefined, document).map((v) => v.message);

      expect(stale({ spec: oldScope, publicClient: true })).toEqual(
        derived.map((name) => `Interface \`${name}\` ${OFF_SURFACE}`),
      );
      expect(stale({ spec: newScope, publicClient: true })).toEqual(
        derived.map((name) => `Interface \`${name}\` ${GONE}`),
      );
    });

    it('resolves the operations of the document with the settings of the document', () => {
      // The scope of a public-client SDK resolves with the narrowed hints.
      // The document resolves with the hints of the config.
      const resolution: OperationResolution = {
        mountRules: { Pets: 'Animals', Admin: 'Staff' },
        operationHints: { 'DELETE /pets/{id}': { name: 'remove' } },
      };
      const live = surface({ classes: { Animals: cls('Animals', 'listPets', 'remove'), Staff: cls('Staff') } });
      const stale = (document: StalenessDocument) =>
        detectStaleSymbols(live, oldScope, newScope, nodeHints, resolution, undefined, document).map((v) => v.message);

      expect(stale({ spec: oldScope, resolution, publicClient: true })).toEqual([
        `Class \`Staff\` ${OFF_SURFACE}`,
        `Method \`Animals.remove\` ${OFF_SURFACE}`,
      ]);
      // Without the settings, the document names `Admin` and `Pets.deletePet`:
      // it does not have `Staff` and `Animals.remove`.
      expect(stale({ spec: oldScope, publicClient: true })).toEqual([
        `Class \`Staff\` ${GONE}`,
        `Method \`Animals.remove\` ${GONE}`,
      ]);
    });

    it('reads a method that the overlay maps to an operation of the document', () => {
      // The manifest maps `DELETE /pets/{id}` to the baseline method `Pets.destroy`.
      const overlay: Pick<OverlayLookup, 'methodByOperation'> = {
        methodByOperation: new Map([
          ['DELETE /pets/{id}', { className: 'Pets', methodName: 'destroy', params: [], returnType: 'void' }],
        ]) as OverlayLookup['methodByOperation'],
      };
      const live = surface({ classes: { Pets: cls('Pets', 'listPets', 'destroy') } });
      const stale = (document: StalenessDocument) =>
        detectStaleSymbols(live, oldScope, newScope, nodeHints, undefined, overlay, document).map((v) => v.message);

      expect(stale({ spec: oldScope, publicClient: true })).toEqual([`Method \`Pets.destroy\` ${OFF_SURFACE}`]);
      expect(stale({ spec: newScope, publicClient: true })).toEqual([`Method \`Pets.destroy\` ${GONE}`]);
    });
  });

  describe('a run that keeps each operation of the document', () => {
    // After the engine prunes, the scope of a full run does not hold a type
    // that no operation reads. The document still has the type.
    const orphan = model('Orphan', field('id'));
    const orphanKind = anEnum('OrphanKind', 'a', 'b');
    const reader = op('getOrphan', '/orphans/{id}', modelRef('Orphan'));
    /** In the old version, `GET /orphans/{id}` reads `Orphan`, and `Orphan` reads `OrphanKind`. */
    const before = spec({
      models: [model('Pet', field('id')), model('Orphan', field('id'), field('kind', enumRef('OrphanKind')))],
      enums: [orphanKind],
      services: [service('Pets', listPets, reader)],
    });
    /** The new document: the operation is not there, and the two types are. */
    const document = spec({
      models: [model('Pet', field('id')), orphan],
      enums: [orphanKind],
      services: [service('Pets', listPets)],
    });
    /** What a full run writes from the new document. */
    const written = spec({ models: [model('Pet', field('id'))], services: [service('Pets', listPets)] });
    const live = surface({
      classes: { Pets: cls('Pets', 'listPets', 'getOrphan'), Orphan: cls('Orphan') },
      interfaces: { Orphan: iface('Orphan', 'id', 'kind') },
      enums: { OrphanKind: { name: 'OrphanKind', members: { a: 'a', b: 'b' } } },
    });
    const stale = (doc?: StalenessDocument) =>
      detectStaleSymbols(live, before, written, nodeHints, undefined, undefined, doc).map((v) => v.message);

    it('says that no operation reads a type that the document has', () => {
      expect(stale({ spec: document })).toEqual([
        // A model can be a class of the baseline (Ruby, PHP).
        `Class \`Orphan\` ${NO_READER}`,
        `Interface \`Orphan\` ${NO_READER}`,
        `Enum \`OrphanKind\` ${NO_READER}`,
        // The operation left the document.
        `Method \`Pets.getOrphan\` ${GONE}`,
      ]);
      expect(
        detectStaleSymbols(live, before, written, nodeHints, undefined, undefined, { spec: document }).map(
          (v) => v.candidate,
        ),
      ).toEqual([
        '(no operation reads it)',
        '(no operation reads it)',
        '(no operation reads it)',
        '(removed from spec)',
      ]);
    });

    it('keeps the message of before when the type left the document', () => {
      expect(stale({ spec: written })).toEqual([
        `Class \`Orphan\` ${GONE}`,
        `Interface \`Orphan\` ${GONE}`,
        `Enum \`OrphanKind\` ${GONE}`,
        `Method \`Pets.getOrphan\` ${GONE}`,
      ]);
    });

    it('asks the document for its types only', () => {
      // Such a run keeps each operation of the document, so a class of a
      // service or a method is never "a type that no operation reads". A
      // caller can give a new spec with fewer operations all the same. The
      // message of before stays then for the class and for the method.
      const fewerOperations = spec({
        models: [pet, owner],
        enums: [ownerKind],
        services: [service('Pets', listPets)],
      });
      expect(messages({ spec: oldScope }, fewerOperations)).toEqual([
        `Class \`Admin\` ${GONE}`,
        `Method \`Pets.deletePet\` ${GONE}`,
      ]);
      expect(messages({ spec: oldScope, publicClient: true }, fewerOperations)).toEqual([
        `Class \`Admin\` ${OFF_SURFACE}`,
        `Method \`Pets.deletePet\` ${OFF_SURFACE}`,
      ]);
    });

    it('says that no operation reads a field of a type that the run does not write', () => {
      // The name `Owner` stays in the new spec as the name of a service
      // class, and the model `Owner` is not written. Its field is stale.
      const stillNamed = spec({
        models: [model('Pet', field('id'))],
        services: [service('Pets', listPets), service('Owner', op('getOwner', '/owner'))],
      });
      const document = spec({ ...stillNamed, models: [model('Pet', field('id')), owner], enums: [ownerKind] });
      const live = surface({ interfaces: { Owner: iface('Owner', 'id', 'kind') } });
      const stale = (doc?: StalenessDocument) =>
        detectStaleSymbols(live, oldScope, stillNamed, nodeHints, undefined, undefined, doc).map((v) => v.message);

      expect(stale()).toEqual([`Field \`Owner.id\` ${GONE}`, `Field \`Owner.kind\` ${GONE}`]);
      expect(stale({ spec: document })).toEqual([
        `Field \`Owner.id\` ${NO_READER}`,
        `Field \`Owner.kind\` ${NO_READER}`,
      ]);
    });
  });

  describe('what the document does not change', () => {
    const documents: [string, StalenessDocument | undefined][] = [
      ['no document', undefined],
      ['the old document, public client', { spec: oldScope, publicClient: true }],
      ['the new scope, public client', { spec: newScope, publicClient: true }],
      ['the old document', { spec: oldScope }],
      ['the new scope', { spec: newScope }],
    ];

    it('gives the message of before for each symbol without a document', () => {
      expect(messages()).toEqual([
        `Class \`Admin\` ${GONE}`,
        `Interface \`Owner\` ${GONE}`,
        `Type alias \`OwnerKind\` ${GONE}`,
        `Enum \`OwnerKind\` ${GONE}`,
        `Field \`Pet.status\` ${GONE}`,
        `Method \`Pets.deletePet\` ${GONE}`,
      ]);
    });

    it.each(documents)('finds the same stale symbols: %s', (_name, document) => {
      const found = (doc?: StalenessDocument) =>
        detectStaleSymbols(baseline, oldScope, newScope, nodeHints, undefined, undefined, doc).map(
          ({ category, severity, symbolPath, baseline: held }) => ({ category, severity, symbolPath, held }),
        );
      expect(found(document)).toEqual(found());
    });

    it.each(documents)('finds no stale symbol when the two scopes are the same: %s', (_name, document) => {
      expect(detectStaleSymbols(baseline, oldScope, oldScope, nodeHints, undefined, undefined, document)).toEqual([]);
    });

    it('does not find a symbol stale because the document does not have it', () => {
      // The baseline holds `Legacy`, and no spec had it.
      const live = surface({ interfaces: { Legacy: iface('Legacy', 'id') } });
      expect(
        detectStaleSymbols(live, oldScope, newScope, nodeHints, undefined, undefined, {
          spec: newScope,
          publicClient: true,
        }),
      ).toEqual([]);
    });
  });
});
