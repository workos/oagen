/**
 * Issue #920: since #867 and #912, a field typed by an enum or a model that
 * only has a new name is an additive `field-type-changed`. A parameter and a
 * response header typed by the same enum or model compared the two types by
 * name (`typeRefsEqual`). Each was thus a breaking `param-type-changed` or
 * `header-type-changed` beside the `enum-renamed` or `model-renamed`.
 *
 * `diffParams`, `headerChanges` and `diffWebhookParams` now read the type
 * through to its shape (`renamedFieldType`), as `diffFields` does. The same
 * shape with a different name is an additive entry, and its `details` name
 * the two types. The limits of the two types are compared level by level,
 * as for a type that kept its name.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffOperations } from '../../src/differ/operations.js';
import type {
  Change,
  DiffConfig,
  DiffReport,
  ParamChange,
  ParamLocation,
  ResponseHeaderChange,
} from '../../src/differ/types.js';
import { diffCommand } from '../../src/cli/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import type { ApiSpec } from '../../src/ir/types.js';

const OPENAPI_VERSIONS = ['3.1.0', '3.0.3'] as const;

type Schema = Record<string, unknown>;
type Schemas = Record<string, Schema>;

let dir: string | undefined;
let written = 0;
afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

/** Writes an OpenAPI document to the temporary directory of this file and returns its path. */
async function writeSpec(doc: unknown): Promise<string> {
  dir ??= await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-920-'));
  const file = path.join(dir, `${written++}.json`);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** Parses a document. The warnings of the parser are not shown. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await parseSpec(await writeSpec(doc));
  } finally {
    warn.mockRestore();
  }
}

/** `diffSpecs` for two documents. */
async function diffDocuments(oldDoc: unknown, newDoc: unknown): Promise<DiffReport> {
  return diffSpecs(await parse(oldDoc), await parse(newDoc));
}

/** The exit code of `oagen diff` for two documents, with the `diff` section when one is given. */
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
const kind: Schema = { type: 'string', enum: ['cat', 'dog'] };
const owner: Schema = { type: 'object', properties: { name: string }, required: ['name'] };
/** The `Pet` of the issue, with `kind` typed by `name`. */
const pet = (name: string): Schema => ({
  type: 'object',
  properties: { id: string, kind: ref(name) },
  required: ['id'],
});
const json = (schema: Schema) => ({ content: { 'application/json': { schema } } });
const document = (openapi: string, paths: Schema, schemas: Schemas, extra: Schema = {}) => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths,
  components: { schemas },
  ...extra,
});

/** The operation of the issue: `GET /pets` with a `kind` parameter in `location` and an `X-Kind` header, each typed by `type`. */
const listPets = (type: Schema, location: ParamLocation = 'query'): Schema => ({
  [location === 'path' ? '/pets/{kind}' : '/pets']: {
    get: {
      operationId: 'listPets',
      parameters: [{ name: 'kind', in: location, ...(location === 'path' ? { required: true } : {}), schema: type }],
      responses: {
        '200': {
          description: 'OK',
          headers: { 'X-Kind': { schema: type } },
          ...json({ type: 'array', items: ref('Pet') }),
        },
      },
    },
  },
});

type Modified = Extract<Change, { kind: 'operation-modified' }>;
const operation = ({ changes }: DiffReport): Modified | undefined =>
  changes.find((change): change is Modified => change.kind === 'operation-modified');
/** Every change but an `operation-modified`, as `kind name`, sorted. A rename is `kind oldName → newName`. */
const others = ({ changes }: DiffReport): string[] =>
  changes
    .filter((change) => change.kind !== 'operation-modified')
    .map((change) => {
      if ('oldName' in change) return `${change.kind} ${change.oldName} → ${change.newName}`;
      return `${change.kind} ${'name' in change ? change.name : ''}`;
    })
    .sort();
const renamedParam = (paramLocation: ParamLocation, from: string, to: string, paramName = 'kind'): ParamChange => ({
  kind: 'param-type-changed',
  paramName,
  classification: 'additive',
  paramLocation,
  details: `type renamed from ${from} to ${to}`,
});
const renamedHeader = (at: Pick<ResponseHeaderChange, 'statusCode' | 'fallback'>, from: string, to: string) => ({
  kind: 'header-type-changed',
  headerName: 'X-Kind',
  ...at,
  classification: 'additive',
  details: `type renamed from ${from} to ${to}`,
});

describe.each(OPENAPI_VERSIONS)(
  'a parameter or a header typed by a type that was only renamed (#920, OpenAPI %s)',
  (openapi) => {
    const before = document(openapi, listPets(ref('Kind')), { Pet: pet('Kind'), Kind: kind });
    const after = document(openapi, listPets(ref('PetKind')), { Pet: pet('PetKind'), PetKind: kind });

    it('the issue: each keeps its type, as `Pet.kind` does', async () => {
      const report = await diffDocuments(before, after);
      expect(operation(report)?.paramChanges).toEqual([renamedParam('query', 'Kind', 'PetKind')]);
      expect(operation(report)?.responseHeaderChanges).toEqual([renamedHeader({ statusCode: 200 }, 'Kind', 'PetKind')]);
      expect(operation(report)?.classification).toBe('additive');
      // The enums diff reports the rename one time.
      expect(others(report)).toEqual(['enum-renamed Kind → PetKind', 'model-modified Pet']);
      expect(report.summary.breaking).toBe(1);
      expect(await exitCodeOf(before, after)).toBe(2);
      // One entry for the rename approves it, at every site the enum types.
      const allow = [
        { kind: 'enum-renamed' as const, oldName: 'Kind', newName: 'PetKind', reason: 'Renamed to PetKind.' },
      ];
      expect(await exitCodeOf(before, after, { allow })).toBe(1);
      // Back the other way.
      const back = await diffDocuments(after, before);
      expect(operation(back)?.paramChanges).toEqual([renamedParam('query', 'PetKind', 'Kind')]);
      expect(operation(back)?.responseHeaderChanges).toEqual([renamedHeader({ statusCode: 200 }, 'PetKind', 'Kind')]);
    });

    it('reads a model that was only renamed the same way', async () => {
      const oldDoc = document(openapi, listPets(ref('Owner')), { Pet: pet('Owner'), Owner: owner });
      const newDoc = document(openapi, listPets(ref('PetOwner')), { Pet: pet('PetOwner'), PetOwner: owner });
      const report = await diffDocuments(oldDoc, newDoc);
      expect(operation(report)?.paramChanges).toEqual([renamedParam('query', 'Owner', 'PetOwner')]);
      expect(operation(report)?.responseHeaderChanges).toEqual([
        renamedHeader({ statusCode: 200 }, 'Owner', 'PetOwner'),
      ]);
      expect(operation(report)?.classification).toBe('additive');
      expect(others(report)).toEqual(['model-modified Pet', 'model-renamed Owner → PetOwner']);
    });

    it.each(['path', 'query', 'header', 'cookie'] as const)('reads a %s parameter the same way', async (location) => {
      const oldDoc = document(openapi, listPets(ref('Kind'), location), { Pet: pet('Kind'), Kind: kind });
      const newDoc = document(openapi, listPets(ref('PetKind'), location), { Pet: pet('PetKind'), PetKind: kind });
      const report = await diffDocuments(oldDoc, newDoc);
      expect(operation(report)?.paramChanges).toEqual([renamedParam(location, 'Kind', 'PetKind')]);
      expect(operation(report)?.classification).toBe('additive');
    });

    it('reads the header of each response entry the same way', async () => {
      const header = (type: Schema) => ({ headers: { 'X-Kind': { schema: type } } });
      const paths = (type: Schema): Schema => ({
        '/pets': {
          post: {
            operationId: 'createPet',
            requestBody: { required: true, ...json(ref('Pet')) },
            responses: {
              '200': { description: 'OK', ...header(type), ...json(ref('Pet')) },
              '201': { description: 'Created', ...header(type), ...json(ref('Pet')) },
              '404': { description: 'Not Found', ...header(type) },
              '5XX': { description: 'Server Error', ...header(type) },
              default: { description: 'Error', ...header(type) },
            },
          },
        },
      });
      const oldDoc = document(openapi, paths(ref('Kind')), { Pet: pet('Kind'), Kind: kind });
      const newDoc = document(openapi, paths(ref('PetKind')), { Pet: pet('PetKind'), PetKind: kind });
      const report = await diffDocuments(oldDoc, newDoc);
      const entries = operation(report)?.responseHeaderChanges ?? [];
      expect(entries).toHaveLength(5);
      expect(entries).toEqual(
        expect.arrayContaining(
          [
            { statusCode: 200 },
            { statusCode: 201 },
            { statusCode: 404 },
            { fallback: '5XX' },
            { fallback: 'default' },
          ].map((at) => renamedHeader(at as Pick<ResponseHeaderChange, 'statusCode' | 'fallback'>, 'Kind', 'PetKind')),
        ),
      );
      expect(operation(report)?.classification).toBe('additive');
    });

    it('reads the renamed type under the same wrapper on both sides', async () => {
      const wrappers: Array<[wrap: (inner: Schema) => Schema, label: (name: string) => string]> = [
        [(inner) => ({ type: 'array', items: inner }), (name) => `array<${name}>`],
        [(inner) => ({ oneOf: [inner, { type: 'integer' }] }), (name) => `union<${name}|integer>`],
      ];
      for (const [wrap, label] of wrappers) {
        const oldDoc = document(openapi, listPets(wrap(ref('Kind'))), { Pet: pet('Kind'), Kind: kind });
        const newDoc = document(openapi, listPets(wrap(ref('PetKind'))), { Pet: pet('PetKind'), PetKind: kind });
        const report = await diffDocuments(oldDoc, newDoc);
        expect(operation(report)?.paramChanges).toEqual([renamedParam('query', label('Kind'), label('PetKind'))]);
        expect(operation(report)?.responseHeaderChanges).toEqual([
          renamedHeader({ statusCode: 200 }, label('Kind'), label('PetKind')),
        ]);
      }
    });

    it('keeps an enum that also changed a breaking type change', async () => {
      const widened = document(openapi, listPets(ref('PetKind')), {
        Pet: pet('PetKind'),
        PetKind: { type: 'string', enum: ['cat', 'dog', 'fish'] },
      });
      const report = await diffDocuments(before, widened);
      expect(operation(report)?.paramChanges).toEqual([
        { kind: 'param-type-changed', paramName: 'kind', classification: 'breaking', paramLocation: 'query' },
      ]);
      expect(operation(report)?.responseHeaderChanges).toEqual([
        { kind: 'header-type-changed', headerName: 'X-Kind', statusCode: 200, classification: 'breaking' },
      ]);
      expect(operation(report)?.classification).toBe('breaking');
    });

    // #390: two names that both documents declare are not a rename.
    it('keeps a parameter moved between two enums both documents declare a breaking type change', async () => {
      const schemas = { Pet: { ...pet('Kind'), properties: { id: string, kind: ref('Kind'), copy: ref('KindCopy') } } };
      const oldDoc = document(openapi, listPets(ref('Kind')), { ...schemas, Kind: kind, KindCopy: kind });
      const newDoc = document(openapi, listPets(ref('KindCopy')), { ...schemas, Kind: kind, KindCopy: kind });
      const report = await diffDocuments(oldDoc, newDoc);
      expect(operation(report)?.paramChanges).toEqual([
        { kind: 'param-type-changed', paramName: 'kind', classification: 'breaking', paramLocation: 'query' },
      ]);
      expect(operation(report)?.responseHeaderChanges).toEqual([
        { kind: 'header-type-changed', headerName: 'X-Kind', statusCode: 200, classification: 'breaking' },
      ]);
      expect(others(report)).toEqual([]);
    });

    it('compares by name alone without the documents, as before', async () => {
      const [oldSpec, newSpec] = [await parse(before), await parse(after)];
      const [change] = diffOperations('Pets', oldSpec.services[0].operations, newSpec.services[0].operations);
      expect(change).toMatchObject({
        kind: 'operation-modified',
        paramChanges: [{ kind: 'param-type-changed', classification: 'breaking' }],
        responseHeaderChanges: [{ kind: 'header-type-changed', classification: 'breaking' }],
        classification: 'breaking',
      });
    });

    describe('limits beside the rename', () => {
      /** The limits entries of the parameter and the header. */
      const limits = (report: DiffReport) => ({
        param: operation(report)?.paramChanges?.filter((change) => change.kind === 'param-constraints-changed'),
        header: operation(report)?.responseHeaderChanges?.filter(
          (change) => change.kind === 'header-constraints-changed',
        ),
      });
      const sites: Array<[label: string, at: string, type: (inner: Schema, maxItems: number) => Schema]> = [
        ['the type', '', (inner, maxItems) => ({ type: 'array', items: inner, maxItems })],
        // `pairVariants` pairs by name, so it does not pair this variant without the test of the rename.
        [
          'a variant that holds the renamed type',
          'variants[0].',
          (inner, maxItems) => ({ oneOf: [{ type: 'array', items: inner, maxItems }, { type: 'integer' }] }),
        ],
      ];

      it.each(sites)('are reported on %s as on a type that kept its name', async (_label, at, type) => {
        const doc = (name: string, maxItems: number) =>
          document(openapi, listPets(type(ref(name), maxItems)), { Pet: pet(name), [name]: kind });
        const inPlace = limits(await diffDocuments(doc('Kind', 10), doc('Kind', 5)));
        const report = await diffDocuments(doc('Kind', 10), doc('PetKind', 5));
        expect(limits(report)).toEqual(inPlace);
        // A tightened limit breaks a caller; the SDK only reads a header.
        expect(limits(report)).toMatchObject({
          param: [{ classification: 'breaking', details: `${at}maxItems 10 → 5` }],
          header: [{ classification: 'additive', details: `${at}maxItems 10 → 5` }],
        });
        expect(operation(report)?.paramChanges?.[0]).toMatchObject({
          kind: 'param-type-changed',
          classification: 'additive',
        });
        expect(operation(report)?.responseHeaderChanges?.[0]).toMatchObject({
          kind: 'header-type-changed',
          classification: 'additive',
        });
        expect(operation(report)?.classification).toBe('breaking');
      });
    });

    it('reads a parameter of a callback the same way', async () => {
      const subscribe = (type: Schema): Schema => ({
        '/subscriptions': {
          post: {
            operationId: 'subscribe',
            requestBody: { required: true, ...json(ref('Pet')) },
            responses: { '204': { description: 'No Content' } },
            callbacks: {
              onPet: {
                '{$request.body#/id}': {
                  post: {
                    parameters: [{ name: 'kind', in: 'query', schema: type }],
                    requestBody: { required: true, ...json(ref('Pet')) },
                    responses: { '200': { description: 'OK' } },
                  },
                },
              },
            },
          },
        },
      });
      const oldDoc = document(openapi, subscribe(ref('Kind')), { Pet: pet('Kind'), Kind: kind });
      const newDoc = document(openapi, subscribe(ref('PetKind')), { Pet: pet('PetKind'), PetKind: kind });
      const report = await diffDocuments(oldDoc, newDoc);
      expect(report.changes.find((change) => change.kind === 'callback-modified')).toMatchObject({
        paramChanges: [renamedParam('query', 'Kind', 'PetKind')],
        classification: 'additive',
      });
    });
  },
);

describe('a parameter of a webhook typed by a type that was only renamed (#920)', () => {
  const webhooks = (type: Schema): Schema => ({
    webhooks: {
      petAdopted: {
        post: {
          parameters: [{ name: 'kind', in: 'header', schema: type }],
          requestBody: { required: true, ...json(ref('Pet')) },
          responses: { '200': { description: 'OK' } },
        },
      },
    },
  });
  const hook = ({ changes }: DiffReport) => changes.find((change) => change.kind === 'webhook-modified');

  it('keeps its type, as on an operation', async () => {
    const oldDoc = document('3.1.0', {}, { Pet: pet('Kind'), Kind: kind }, webhooks(ref('Kind')));
    const newDoc = document('3.1.0', {}, { Pet: pet('PetKind'), PetKind: kind }, webhooks(ref('PetKind')));
    const report = await diffDocuments(oldDoc, newDoc);
    expect(hook(report)).toMatchObject({
      paramChanges: [renamedParam('header', 'Kind', 'PetKind')],
      classification: 'additive',
    });
    expect(others(report)).toEqual([
      'enum-renamed Kind → PetKind',
      'model-modified Pet',
      'webhook-modified petAdopted',
    ]);
  });

  it('reports the limits of a variant that holds the renamed type as on a type that kept its name', async () => {
    const type = (name: string, maxItems: number) => ({
      oneOf: [{ type: 'array', items: ref(name), maxItems }, { type: 'integer' }],
    });
    const doc = (name: string, maxItems: number) =>
      document('3.1.0', {}, { Pet: pet(name), [name]: kind }, webhooks(type(name, maxItems)));
    const report = await diffDocuments(doc('Kind', 10), doc('PetKind', 5));
    // The receiver only reads the value, so a tightened limit is additive.
    expect(hook(report)).toMatchObject({
      paramChanges: [
        renamedParam('header', 'union<array<Kind>|integer>', 'union<array<PetKind>|integer>'),
        { kind: 'param-constraints-changed', classification: 'additive', details: 'variants[0].maxItems 10 → 5' },
      ],
      classification: 'additive',
    });
  });
});
