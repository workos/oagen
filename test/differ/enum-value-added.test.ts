/**
 * Issue #762: `diffEnumValues` classified every value an enum gains as
 * additive, wherever the enum is used. For an enum a request takes that is
 * right: a caller may send one more value. For a closed enum a response
 * returns it is not: a client built for the old document receives a value
 * it has never seen, and a regenerated SDK's literal union gains a member,
 * so a `switch` that covered every member no longer does. `oagen diff`
 * passed that change as additive and exited 1.
 *
 * A `value-added` entry is now breaking where the SDK reads the enum closed
 * to the value in the old document — a response returns it, or a webhook
 * or a callback delivers it (`buildEnumReadIndex`, `readsClosed`) — and
 * says `closed where the SDK reads it`. It stays additive when only
 * requests take the enum, when nothing reaches it, when only the new
 * document returns it, and when it is open to the value wherever it is
 * read: a variant of a `oneOf`/`anyOf` another variant of which is a
 * primitive that admits the value.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffSpecs } from '../../src/differ/diff.js';
import { buildDirectionIndex, buildEnumReadIndex, directionOf, readsClosed } from '../../src/differ/direction.js';
import type { Change, DiffReport, EnumModified } from '../../src/differ/types.js';
import { diffCommand } from '../../src/cli/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';
import type { ApiSpec, Enum, Model, Operation, TypeRef } from '../../src/ir/types.js';

const OPENAPI_VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof OPENAPI_VERSIONS)[number];

type Schema = Record<string, unknown>;
type Value = string | number;

let dir: string | undefined;
let written = 0;
afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

/** Writes an OpenAPI document to this file's temp dir and returns its path. */
async function writeSpec(doc: unknown): Promise<string> {
  dir ??= await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-762-'));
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

/** The exit code `oagen diff` ends with for the two documents. */
async function exitCodeOf(oldDoc: unknown, newDoc: unknown): Promise<number> {
  const [oldPath, newPath] = [await writeSpec(oldDoc), await writeSpec(newDoc)];
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const error = (await diffCommand({ old: oldPath, new: newPath }).catch((e: unknown) => e)) as { exitCode: number };
    return error.exitCode;
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
}

/** The exit code `diffCommand` picks from a summary: 2 breaking, 1 any other change, 0 nothing. */
const exitOf = ({ summary }: DiffReport): number =>
  summary.breaking > 0 ? 2 : summary.modified + summary.removed + summary.added > 0 ? 1 : 0;

const enumChanges = ({ changes }: DiffReport): EnumModified[] =>
  changes.filter((change): change is EnumModified => change.kind === 'enum-modified');

/** What the issue's script prints for a report: one line per change, with the values it lists. */
const lines = ({ changes }: DiffReport): string[] =>
  changes.map((change: Change) => {
    const values = 'valueChanges' in change ? change.valueChanges.map(({ valueName }) => valueName).join(', ') : '';
    return `${change.kind} ${'name' in change ? change.name : ''}: ${change.classification} (${values})`;
  });

/** The report's one enum change, as `<classification>: <kind> <value> <classification>[ (<details>)], …`. */
const verdict = (report: DiffReport): string => {
  const found = enumChanges(report);
  expect(found).toHaveLength(1);
  const values = found[0].valueChanges.map(
    ({ kind, valueName, classification, details }) =>
      `${kind} ${valueName} ${classification}${details ? ` (${details})` : ''}`,
  );
  return `${found[0].classification}: ${values.join(', ')}`;
};

const BREAKING = 'breaking: value-added BIRD breaking (closed where the SDK reads it)';
const ADDITIVE = 'additive: value-added BIRD additive';

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str: Schema = { type: 'string' };
const object = (properties: Record<string, Schema>): Schema => ({ type: 'object', properties });
const json = (schema: Schema) => ({ content: { 'application/json': { schema } } });
const ok = (schema?: Schema) => ({ description: 'OK', ...(schema ? json(schema) : {}) });
const noContent = { '204': { description: 'No Content' } };

/** The `type` a list of values is written with; none for one that mixes strings and numbers. */
const typeOf = (values: Value[]): Schema =>
  values.every((value) => typeof value === 'string')
    ? { type: 'string' }
    : values.every((value) => typeof value === 'number' && Number.isInteger(value))
      ? { type: 'integer' }
      : values.every((value) => typeof value === 'number')
        ? { type: 'number' }
        : {};
const closed = (values: Value[]): Schema => ({ ...typeOf(values), enum: values });
const open = (values: Value[]): Schema => ({ anyOf: [closed(values), str] });

/** A document under construction: a site adds its paths, schemas and webhooks to it. */
interface Draft {
  paths: Record<string, Record<string, unknown>>;
  schemas: Record<string, Schema>;
  webhooks: Record<string, unknown>;
}

const operation = (draft: Draft, route: string, method: string, op: Record<string, unknown>): void => {
  draft.paths[route] = { ...draft.paths[route], [method]: op };
};
const getPet = (draft: Draft, responses: Record<string, unknown>): void =>
  operation(draft, '/pets/{petId}', 'get', {
    operationId: 'getPet',
    parameters: [{ name: 'petId', in: 'path', required: true, schema: str }],
    responses,
  });
const createPet = (draft: Draft, op: Record<string, unknown>): void =>
  operation(draft, '/pets', 'post', { operationId: 'createPet', responses: noContent, ...op });
const search = (draft: Draft, parameter: Record<string, unknown>): void =>
  operation(draft, '/pets/search', 'get', { operationId: 'searchPets', parameters: [parameter], responses: noContent });
/** `Pet`, with `properties` beside its `id`, returned by `getPet`. */
const returnPet = (draft: Draft, properties: Record<string, Schema>): void => {
  draft.schemas.Pet = object({ id: str, ...properties });
  getPet(draft, { '200': ok(ref('Pet')) });
};
const listPets = (draft: Draft, envelope: Record<string, Schema>): void =>
  operation(draft, '/pets', 'get', {
    operationId: 'listPets',
    parameters: [
      { name: 'after', in: 'query', schema: str },
      { name: 'limit', in: 'query', schema: { type: 'integer' } },
    ],
    responses: {
      '200': ok(
        object({ data: { type: 'array', items: ref('Pet') }, list_metadata: object({ after: str }), ...envelope }),
      ),
    },
  });
const webhook = (draft: Draft, hook: Record<string, unknown>): void => {
  draft.webhooks.petAdopted = {
    post: { operationId: 'onPetAdopted', responses: { '200': { description: 'OK' } }, ...hook },
  };
};

type Place = (draft: Draft, schema: Schema, openapi: Version) => void;

/** Every site a response-side seed reaches: what the SDK's user reads. */
const RESPONSE_SITES: Record<string, Place> = {
  'a field of the response model': (draft, schema) => returnPet(draft, { status: schema }),
  'one level down, in an inline model': (draft, schema) => returnPet(draft, { owner: object({ tier: schema }) }),
  'one level down, in a component model': (draft, schema) => {
    draft.schemas.Owner = object({ tier: schema });
    returnPet(draft, { owner: ref('Owner') });
  },
  'under a nullable model': (draft, schema, openapi) => {
    draft.schemas.Owner = object({ tier: schema });
    returnPet(draft, {
      owner:
        openapi === '3.1.0' ? { oneOf: [ref('Owner'), { type: 'null' }] } : { nullable: true, allOf: [ref('Owner')] },
    });
  },
  "an array's items": (draft, schema) => returnPet(draft, { tags: { type: 'array', items: schema } }),
  "an array of arrays' items": (draft, schema) =>
    returnPet(draft, { grid: { type: 'array', items: { type: 'array', items: schema } } }),
  "a map's values": (draft, schema) => returnPet(draft, { labels: { type: 'object', additionalProperties: schema } }),
  "a model's additional properties": (draft, schema) => {
    draft.schemas.Pet = { type: 'object', properties: { id: str }, additionalProperties: schema };
    getPet(draft, { '200': ok(ref('Pet')) });
  },
  'the whole body': (draft, schema) => getPet(draft, { '200': ok(schema) }),
  "the whole body's items": (draft, schema) => getPet(draft, { '200': ok({ type: 'array', items: schema }) }),
  'a 404 body': (draft, schema) =>
    getPet(draft, { '200': ok(), '404': { description: 'Not Found', ...json(object({ code: schema })) } }),
  'the whole 409 body': (draft, schema) =>
    getPet(draft, { '200': ok(), '409': { description: 'Conflict', ...json(schema) } }),
  'a `default` body': (draft, schema) =>
    getPet(draft, { '200': ok(), default: { description: 'Error', ...json(object({ code: schema })) } }),
  'a `4XX` body': (draft, schema) =>
    getPet(draft, { '200': ok(), '4XX': { description: 'Error', ...json(object({ code: schema })) } }),
  'a response header': (draft, schema) =>
    getPet(draft, { '200': { description: 'OK', headers: { 'X-Status': { schema } }, ...json(str) } }),
  "an error's header": (draft, schema) =>
    getPet(draft, { '200': ok(), '429': { description: 'Slow down', headers: { 'X-Reason': { schema } } } }),
  'a secondary media type': (draft, schema) =>
    getPet(draft, {
      '200': {
        description: 'OK',
        content: {
          'application/json': { schema: object({ id: str }) },
          'application/yaml': { schema: object({ status: schema }) },
        },
      },
    }),
  'a 201 beside the 200': (draft, schema) =>
    getPet(draft, {
      '200': ok(object({ id: str })),
      '201': { description: 'Created', ...json(object({ status: schema })) },
    }),
  'a `2XX` body': (draft, schema) =>
    getPet(draft, { '2XX': { description: 'OK', ...json(object({ status: schema })) } }),
  "a paginated list's item": (draft, schema) => {
    draft.schemas.Pet = object({ id: str, status: schema });
    listPets(draft, {});
  },
  "a paginated list's envelope": (draft, schema) => {
    draft.schemas.Pet = object({ id: str });
    listPets(draft, { mode: schema });
  },
  'a callback payload': (draft, schema) =>
    createPet(draft, {
      requestBody: json(object({ url: str })),
      callbacks: {
        onEvent: {
          '{$request.body#/url}': {
            post: { requestBody: json(object({ status: schema })), responses: { '200': { description: 'OK' } } },
          },
        },
      },
    }),
  "a discriminated union's variant": (draft, schema) => {
    draft.schemas.Cat = { type: 'object', properties: { type: { const: 'cat' }, mood: schema }, required: ['type'] };
    draft.schemas.Dog = { type: 'object', properties: { type: { const: 'dog' }, name: str }, required: ['type'] };
    draft.schemas.Pet = { oneOf: [ref('Cat'), ref('Dog')], discriminator: { propertyName: 'type' } };
    getPet(draft, { '200': ok(ref('Pet')) });
  },
  "an inline union's model variant": (draft, schema) => {
    draft.schemas.Cat = object({ mood: schema });
    draft.schemas.Dog = object({ name: str });
    returnPet(draft, { animal: { oneOf: [ref('Cat'), ref('Dog')] } });
  },
};

/** `Pet` built on `Animal`, which declares the field. */
const allOfBase: Place = (draft, schema) => {
  draft.schemas.Animal = object({ kind: schema });
  draft.schemas.Pet = { allOf: [ref('Animal'), object({ name: str })] };
  getPet(draft, { '200': ok(ref('Pet')) });
};

/** A second operation's response, for a document that returns the enum twice. */
const ownerResponse: Place = (draft, schema) =>
  operation(draft, '/owners/{ownerId}', 'get', {
    operationId: 'getOwner',
    parameters: [{ name: 'ownerId', in: 'path', required: true, schema: str }],
    responses: { '200': ok(object({ mood: schema })) },
  });

/** A webhook is an OAS 3.1 construct. */
const WEBHOOK_SITES: Record<string, Place> = {
  'a webhook payload': (draft, schema) => webhook(draft, { requestBody: json(object({ status: schema })) }),
  'a webhook header': (draft, schema) =>
    webhook(draft, { parameters: [{ name: 'X-Event', in: 'header', schema }], requestBody: json(object({ id: str })) }),
};

/** Every site a request-side seed reaches: what the SDK's user sends. */
const REQUEST_SITES: Record<string, Place> = {
  'a field of the request model': (draft, schema) => {
    draft.schemas.CreatePet = object({ size: schema });
    createPet(draft, { requestBody: { required: true, ...json(ref('CreatePet')) } });
  },
  'the whole request body': (draft, schema) => createPet(draft, { requestBody: { required: true, ...json(schema) } }),
  "a request array's items": (draft, schema) =>
    createPet(draft, { requestBody: json(object({ sizes: { type: 'array', items: schema } })) }),
  'a second request media type': (draft, schema) =>
    createPet(draft, {
      requestBody: {
        content: {
          'application/json': { schema: object({ name: str }) },
          'application/xml': { schema: object({ size: schema }) },
        },
      },
    }),
  'a query parameter': (draft, schema) => search(draft, { name: 'order', in: 'query', schema }),
  'a header parameter': (draft, schema) => search(draft, { name: 'X-Mode', in: 'header', schema }),
  'a cookie parameter': (draft, schema) => search(draft, { name: 'mode', in: 'cookie', schema }),
  'a path parameter': (draft, schema) =>
    operation(draft, '/pets/by/{kind}', 'get', {
      operationId: 'listPetsByKind',
      parameters: [{ name: 'kind', in: 'path', required: true, schema }],
      responses: noContent,
    }),
};

/** Sites no seed reaches: the enum is on neither side of the wire. */
const UNREACHED_SITES: Record<string, Place> = {
  'a component nothing references': (draft, schema) => {
    draft.schemas.Orphan = schema;
  },
  'a field of a model nothing references': (draft, schema) => {
    draft.schemas.Orphan = object({ mood: schema });
  },
  // A response body under `application/xml` is a string whatever its schema says.
  'an `application/xml` response body, which the parser does not read': (draft, schema) =>
    getPet(draft, {
      '200': {
        description: 'OK',
        content: {
          'application/json': { schema: object({ id: str }) },
          'application/xml': { schema: object({ status: schema }) },
        },
      },
    }),
};

interface Layout {
  /** Reverse the order of `paths` and of `components.schemas`. */
  reversed?: boolean;
}

const reverse = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).reverse());

/** A document made of the given placements, each a site and the schema written there. */
function documentOf(
  openapi: Version,
  placements: [Place, Schema][],
  schemas: Record<string, Schema> = {},
  layout: Layout = {},
) {
  const draft: Draft = { paths: {}, schemas: { ...schemas }, webhooks: {} };
  for (const [place, schema] of placements) place(draft, schema, openapi);
  // Something for the document to be about when the enum is on neither side.
  operation(draft, '/health', 'get', { operationId: 'getHealth', responses: noContent });
  return {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: layout.reversed ? reverse(draft.paths) : draft.paths,
    ...(Object.keys(draft.webhooks).length > 0 ? { webhooks: draft.webhooks } : {}),
    components: { schemas: layout.reversed ? reverse(draft.schemas) : draft.schemas },
  };
}

const CATS: Value[] = ['cat', 'dog'];
const BIRDS: Value[] = ['cat', 'dog', 'bird'];

/** The report for one site whose schema goes from `before` to `after`. */
const diffAt = (openapi: Version, place: Place, before: Schema, after: Schema, schemas: [Schema?, Schema?] = []) =>
  diffDocuments(
    documentOf(openapi, [[place, before]], schemas[0] ? { Mood: schemas[0] } : {}),
    documentOf(openapi, [[place, after]], schemas[1] ? { Mood: schemas[1] } : {}),
  );

/** The enum written inline at the site, then as a `$ref` to the component `Mood`. */
async function bothSpellings(openapi: Version, place: Place, form: (values: Value[] | Schema) => Schema) {
  const inline = await diffAt(openapi, place, form(CATS), form(BIRDS));
  const byRef = await diffAt(openapi, place, form(ref('Mood')), form(ref('Mood')), [closed(CATS), closed(BIRDS)]);
  return [inline, byRef];
}

const asClosed = (values: Value[] | Schema): Schema => (Array.isArray(values) ? closed(values) : values);
const asOpen = (values: Value[] | Schema): Schema => ({ anyOf: [asClosed(values), str] });

// ---------------------------------------------------------------------------
// The issue's documents
// ---------------------------------------------------------------------------

/** The issue's `old.json` and `new.json`: `status` returned closed, `kind` returned open, `size` taken. */
const issueDocument = (openapi: Version, status: Value[], kind: Value[], size: Value[]) =>
  documentOf(
    openapi,
    [
      [(draft, pet) => getPet(draft, { '200': ok(pet) }), ref('Pet')],
      [(draft, body) => createPet(draft, { requestBody: { required: true, ...json(body) } }), ref('CreatePet')],
    ],
    { Pet: object({ status: closed(status), kind: open(kind) }), CreatePet: object({ size: closed(size) }) },
  );

describe.each(OPENAPI_VERSIONS)(
  '#762 a value added to a closed enum a response returns is breaking (OAS %s)',
  (openapi) => {
    const oldDoc = issueDocument(openapi, ['available', 'sold'], ['cat', 'dog'], ['small', 'large']);
    const newDoc = issueDocument(
      openapi,
      ['available', 'sold', 'pending'],
      ['cat', 'dog', 'bird'],
      ['small', 'large', 'medium'],
    );

    describe("the issue's documents", () => {
      it('reports `PetStatus` as breaking and leaves `PetKind` and `CreatePetSize` additive', async () => {
        const report = await diffDocuments(oldDoc, newDoc);

        expect(lines(report).sort()).toEqual([
          'enum-modified CreatePetSize: additive (MEDIUM)',
          'enum-modified PetKind: additive (BIRD)',
          'enum-modified PetStatus: breaking (PENDING)',
        ]);
        expect(report.summary).toMatchObject({ added: 0, removed: 0, modified: 3, breaking: 1, additive: 2 });
      });

      it('makes `oagen diff` exit 2, where it exited 1', async () => {
        expect(await exitCodeOf(oldDoc, newDoc)).toBe(2);
      });

      it('says why on the value, and moves nothing else in the change', async () => {
        const report = await diffDocuments(oldDoc, newDoc);

        expect(enumChanges(report).find(({ name }) => name === 'PetStatus')).toMatchInlineSnapshot(`
        {
          "classification": "breaking",
          "deprecatedChanged": false,
          "kind": "enum-modified",
          "name": "PetStatus",
          "valueChanges": [
            {
              "classification": "breaking",
              "details": "closed where the SDK reads it",
              "kind": "value-added",
              "valueName": "PENDING",
            },
          ],
        }
      `);
        // An additive value carries no `details`, as before.
        expect(enumChanges(report).find(({ name }) => name === 'PetKind')).toEqual({
          kind: 'enum-modified',
          name: 'PetKind',
          valueChanges: [{ kind: 'value-added', valueName: 'BIRD', classification: 'additive' }],
          deprecatedChanged: false,
          classification: 'additive',
        });
        expect(report.behaviorChanges).toEqual([]);
      });

      it('still reports every value removed as breaking when the documents are swapped (exit 2)', async () => {
        const report = await diffDocuments(newDoc, oldDoc);

        expect(lines(report).sort()).toEqual([
          'enum-modified CreatePetSize: breaking (MEDIUM)',
          'enum-modified PetKind: breaking (BIRD)',
          'enum-modified PetStatus: breaking (PENDING)',
        ]);
        expect(enumChanges(report).flatMap(({ valueChanges }) => valueChanges)).toEqual(
          ['PENDING', 'BIRD', 'MEDIUM'].map((valueName) => ({
            kind: 'value-removed',
            valueName,
            classification: 'breaking',
          })),
        );
        expect(await exitCodeOf(newDoc, oldDoc)).toBe(2);
      });

      it('calls an enum a request takes and a response returns closed breaking too', async () => {
        const both = (values: Value[]) =>
          documentOf(
            openapi,
            [
              [RESPONSE_SITES['a field of the response model'], ref('Mood')],
              [REQUEST_SITES['a field of the request model'], ref('Mood')],
            ],
            { Mood: closed(values) },
          );
        const report = await diffDocuments(both(CATS), both(BIRDS));

        expect(verdict(report)).toBe(BREAKING);
        expect(exitOf(report)).toBe(2);
      });
    });

    // -------------------------------------------------------------------------
    // Where the enum is used
    // -------------------------------------------------------------------------

    describe('wherever the SDK reads the enum: a response, a webhook, a callback', () => {
      const sites = { ...RESPONSE_SITES, ...(openapi === '3.1.0' ? WEBHOOK_SITES : {}) };

      it.each(Object.keys(sites))(
        '%s: closed is breaking (exit 2), beside a string additive (exit 1)',
        async (site) => {
          for (const report of await bothSpellings(openapi, sites[site], asClosed)) {
            expect(verdict(report)).toBe(BREAKING);
            expect(exitOf(report)).toBe(2);
          }
          // By `$ref`, since a shared error body names an inline enum written
          // beside a string from its values (#612): a value added there gives
          // the enum another name, and no `value-added` is reported.
          const [, openByRef] = await bothSpellings(openapi, sites[site], asOpen);
          expect(verdict(openByRef)).toBe(ADDITIVE);
          expect(exitOf(openByRef)).toBe(1);
        },
      );

      it.each(Object.keys(sites))('%s: closed under a nullable is breaking', async (site) => {
        const nullable = (values: Value[]): Schema =>
          openapi === '3.1.0'
            ? { type: ['string', 'null'], enum: [...values, null] }
            : { type: 'string', nullable: true, enum: [...values, null] };
        const report = await diffAt(openapi, sites[site], nullable(CATS), nullable(BIRDS));

        expect(verdict(report)).toBe(BREAKING);
      });
    });

    describe('a field an `allOf` base declares', () => {
      it('is breaking through the copy the returned model carries', async () => {
        const [inline, byRef] = await bothSpellings(openapi, allOfBase, asClosed);

        expect(verdict(byRef)).toBe(BREAKING);
        // Written inline, the enum is lifted once for `Pet` and once for
        // `Animal`, and the two change together. `Pet`'s is the one a
        // response returns; `Animal` is reached by no seed, as its direction
        // is `unknown`: a base is provenance, not a type `Pet` owns.
        expect(enumChanges(inline).map(({ name, classification }) => `${name}: ${classification}`)).toEqual([
          'AnimalKind: additive',
          'PetKind: breaking',
        ]);
        expect(exitOf(inline)).toBe(2);
      });
    });

    describe('an enum on a `writeOnly` field', () => {
      // A `$ref` takes the flag beside an `allOf` around it, the spelling both OAS versions read.
      const writeOnly = (schema: Schema): Schema =>
        '$ref' in schema ? { allOf: [schema], writeOnly: true } : { ...schema, writeOnly: true };
      const returnedOnly: Place = (draft, schema) => returnPet(draft, { secret: schema });
      const sentAndReturned: Place = (draft, schema) => {
        returnPet(draft, { secret: schema });
        createPet(draft, { requestBody: { required: true, ...json(ref('Pet')) } });
      };

      it('is one a caller sends: additive on a model a response returns, sent too or not', async () => {
        for (const place of [returnedOnly, sentAndReturned]) {
          for (const report of await bothSpellings(openapi, place, (values) => writeOnly(asClosed(values)))) {
            expect(verdict(report)).toBe(ADDITIVE);
            expect(exitOf(report)).toBe(1);
          }
        }
      });

      it('is breaking when another field the response carries has the same enum', async () => {
        const both: Place = (draft, schema) => returnPet(draft, { secret: writeOnly(schema), mood: schema });
        const report = await diffAt(openapi, both, ref('Mood'), ref('Mood'), [closed(CATS), closed(BIRDS)]);

        expect(verdict(report)).toBe(BREAKING);
        expect(exitOf(report)).toBe(2);
      });

      it('is breaking on a `readOnly` field, which a response does carry', async () => {
        const readOnly = (values: Value[]): Schema => ({ ...closed(values), readOnly: true });
        const report = await diffAt(openapi, returnedOnly, readOnly(CATS), readOnly(BIRDS));

        expect(verdict(report)).toBe(BREAKING);
      });
    });

    describe("a model a union's discriminator names without listing it as a variant", () => {
      const dispatching = (cat: string, dog: string): Schema => ({
        oneOf: [ref(cat)],
        discriminator: {
          propertyName: 'type',
          mapping: { cat: `#/components/schemas/${cat}`, dog: `#/components/schemas/${dog}` },
        },
      });
      const dispatch = dispatching('Cat', 'Dog');
      const animals = (values: Value[], cat = 'Cat', dog = 'Dog'): Record<string, Schema> => ({
        [cat]: { type: 'object', properties: { type: str, lives: { type: 'integer' } }, required: ['type'] },
        [dog]: { type: 'object', properties: { type: str, mood: closed(values) }, required: ['type'] },
      });
      const between = (place: Place, schema: Schema, extra: Record<string, Schema> = {}) =>
        diffDocuments(
          documentOf(openapi, [[place, schema]], { ...animals(CATS), ...extra }),
          documentOf(openapi, [[place, schema]], { ...animals(BIRDS), ...extra }),
        );

      it.each(['a field of the response model', 'the whole body', "an array's items"])(
        'is read through an inline union at %s, as through a component one',
        async (site) => {
          const report = await between(RESPONSE_SITES[site], dispatch);

          expect(verdict(report)).toBe(BREAKING);
          expect(exitOf(report)).toBe(2);
        },
      );

      // The IR keeps an inline union's target as the document spells it
      // (`pet_dog`), and the model under the name the parser gives the
      // component (`PetDog`): the differ finds no model of the target's name.
      it.each([
        ['pet_cat', 'pet_dog'],
        ['petCat', 'petDog'],
      ])('is not found where the parser names the component otherwise (%s, %s), as before', async (cat, dog) => {
        const place = RESPONSE_SITES['a field of the response model'];
        const inline = await diffDocuments(
          documentOf(openapi, [[place, dispatching(cat, dog)]], animals(CATS, cat, dog)),
          documentOf(openapi, [[place, dispatching(cat, dog)]], animals(BIRDS, cat, dog)),
        );
        expect(verdict(inline)).toBe(ADDITIVE);

        // The same union as a component names its targets by model, and is read.
        const component = (values: Value[]) => ({ ...animals(values, cat, dog), Animal: dispatching(cat, dog) });
        const named = await diffDocuments(
          documentOf(openapi, [[place, ref('Animal')]], component(CATS)),
          documentOf(openapi, [[place, ref('Animal')]], component(BIRDS)),
        );
        expect(verdict(named)).toBe(BREAKING);
      });

      it('is read through the union written as a component, as before', async () => {
        const report = await between(RESPONSE_SITES['a field of the response model'], ref('Animal'), {
          Animal: dispatch,
        });

        expect(verdict(report)).toBe(BREAKING);
      });

      it('takes the direction of the union for its own changes too, as under a component union', async () => {
        // The walk is the model index's as well: `Dog`, named by the mapping
        // alone, was of unknown direction, and gains a required field here.
        const dogs = (grown: boolean): Record<string, Schema> => ({
          Cat: { type: 'object', properties: { type: str }, required: ['type'] },
          Dog: {
            type: 'object',
            properties: { type: str, ...(grown ? { breed: str } : {}) },
            required: ['type', ...(grown ? ['breed'] : [])],
          },
        });
        const grown = async (placements: [Place, Schema][]) => {
          const report = await diffDocuments(
            documentOf(openapi, placements, dogs(false)),
            documentOf(openapi, placements, dogs(true)),
          );
          return report.changes.map((change) => {
            const fields = 'fieldChanges' in change ? change.fieldChanges.map(({ details }) => details ?? '') : [];
            return `${change.kind} ${'name' in change ? change.name : ''}: ${change.classification} (${fields.join()})`;
          });
        };
        const returned = RESPONSE_SITES['a field of the response model'];
        const taken = REQUEST_SITES['a field of the request model'];

        // Read through a response's union: response-only, so the field is simply always there.
        expect(await grown([[returned, dispatch]])).toEqual([
          'model-modified Dog: additive (required on a response-only model)',
        ]);
        // Sent through a request's union: a caller has to supply the field,
        // and still has to when a response returns `Dog` as well.
        expect(await grown([[taken, dispatch]])).toEqual(['model-modified Dog: breaking ()']);
        expect(
          await grown([
            [taken, dispatch],
            [RESPONSE_SITES['the whole body'], ref('Dog')],
          ]),
        ).toEqual(['model-modified Dog: breaking ()']);
      });

      it('stays additive where only a request takes the union', async () => {
        const report = await between(REQUEST_SITES['a field of the request model'], dispatch);

        expect(verdict(report)).toBe(ADDITIVE);
        expect(exitOf(report)).toBe(1);
      });
    });

    describe('wherever only a request takes the enum', () => {
      it.each(Object.keys(REQUEST_SITES))('%s: additive (exit 1), closed or not', async (site) => {
        for (const form of [asClosed, asOpen]) {
          for (const report of await bothSpellings(openapi, REQUEST_SITES[site], form)) {
            expect(verdict(report)).toBe(ADDITIVE);
            expect(exitOf(report)).toBe(1);
          }
        }
      });
    });

    describe('where nothing reaches the enum', () => {
      it.each(Object.keys(UNREACHED_SITES))('%s: additive, as before', async (site) => {
        const report = await diffAt(openapi, UNREACHED_SITES[site], ref('Mood'), ref('Mood'), [
          closed(CATS),
          closed(BIRDS),
        ]);

        expect(verdict(report)).toBe(ADDITIVE);
        // The XML declaration can break independently of the SDK enum (#986).
        expect(exitOf(report)).toBe(site.includes('application/xml') ? 2 : 1);
      });
    });

    describe('one enum used in several places', () => {
      const field = RESPONSE_SITES['a field of the response model'];
      const elsewhere = ownerResponse;
      const taken = REQUEST_SITES['a field of the request model'];
      const query = REQUEST_SITES['a query parameter'];
      const mood = ref('Mood');
      const openMood = asOpen(mood);

      it.each<[string, [Place, Schema][], string]>([
        [
          'returned closed and taken',
          [
            [field, mood],
            [taken, mood],
          ],
          BREAKING,
        ],
        [
          'taken and returned closed, the request first',
          [
            [taken, mood],
            [field, mood],
          ],
          BREAKING,
        ],
        [
          'taken as a parameter and returned by another operation',
          [
            [query, mood],
            [elsewhere, mood],
          ],
          BREAKING,
        ],
        [
          'taken twice',
          [
            [taken, mood],
            [query, mood],
          ],
          ADDITIVE,
        ],
        [
          'returned open in one place and closed in another',
          [
            [field, openMood],
            [elsewhere, mood],
          ],
          BREAKING,
        ],
        [
          'returned closed in one place and open in another',
          [
            [field, mood],
            [elsewhere, openMood],
          ],
          BREAKING,
        ],
        [
          'returned open twice',
          [
            [field, openMood],
            [elsewhere, openMood],
          ],
          ADDITIVE,
        ],
        [
          'returned open and taken closed',
          [
            [field, openMood],
            [taken, mood],
          ],
          ADDITIVE,
        ],
        [
          'returned closed and taken beside a string',
          [
            [field, mood],
            [taken, openMood],
          ],
          BREAKING,
        ],
      ])('%s', async (_label, placements, expected) => {
        for (const layout of [{}, { reversed: true }]) {
          const report = await diffDocuments(
            documentOf(openapi, placements, { Mood: closed(CATS) }, layout),
            documentOf(openapi, placements, { Mood: closed(BIRDS) }, layout),
          );
          expect(verdict(report)).toBe(expected);
        }
      });
    });

    // -------------------------------------------------------------------------
    // Open and closed
    // -------------------------------------------------------------------------

    describe('how the enum is written where a response returns it', () => {
      const field = RESPONSE_SITES['a field of the response model'];
      const beside =
        (keyword: 'anyOf' | 'oneOf', other: Schema, enumFirst = true) =>
        (values: Value[]): Schema => ({
          [keyword]: enumFirst ? [closed(values), other] : [other, closed(values)],
        });
      const INTEGERS: [Value[], Value[]] = [
        [1, 2],
        [1, 2, 3],
      ];
      const STRINGS: [Value[], Value[]] = [CATS, BIRDS];

      it.each<[string, (values: Value[]) => Schema, [Value[], Value[]], 'additive' | 'breaking']>([
        ['anyOf: [enum, string]', beside('anyOf', str), STRINGS, 'additive'],
        ['anyOf: [string, enum]', beside('anyOf', str, false), STRINGS, 'additive'],
        ['oneOf: [enum, string]', beside('oneOf', str), STRINGS, 'additive'],
        ['oneOf: [string, enum]', beside('oneOf', str, false), STRINGS, 'additive'],
        // A format or a limit on the string does not close it: the SDK reads a string.
        ['beside a string with a format', beside('anyOf', { type: 'string', format: 'uuid' }), STRINGS, 'additive'],
        ['beside a string with a pattern', beside('anyOf', { type: 'string', pattern: '^x-' }), STRINGS, 'additive'],
        ['beside a string with a maxLength', beside('anyOf', { type: 'string', maxLength: 3 }), STRINGS, 'additive'],
        ['beside an untyped schema', beside('anyOf', {}), STRINGS, 'additive'],
        ['an integer enum beside an integer', beside('anyOf', { type: 'integer' }), INTEGERS, 'additive'],
        ['an integer enum beside a number', beside('anyOf', { type: 'number' }), INTEGERS, 'additive'],
        ['an integer enum beside an untyped schema', beside('anyOf', {}), INTEGERS, 'additive'],
        // The other variant has to admit the value that was added.
        ['an integer enum beside a string', beside('anyOf', str), INTEGERS, 'breaking'],
        ['a string enum beside an integer', beside('anyOf', { type: 'integer' }), STRINGS, 'breaking'],
        ['a string enum beside a boolean', beside('anyOf', { type: 'boolean' }), STRINGS, 'breaking'],
        [
          'an integer enum gaining 2.5 beside an integer',
          beside('anyOf', { type: 'integer' }),
          [
            [1, 2],
            [1, 2, 2.5],
          ],
          'breaking',
        ],
        [
          'an integer enum gaining 2.5 beside a number',
          beside('anyOf', { type: 'number' }),
          [
            [1, 2],
            [1, 2, 2.5],
          ],
          'additive',
        ],
        [
          'a number enum beside an integer',
          beside('anyOf', { type: 'integer' }),
          [
            [1.5, 2.5],
            [1.5, 2.5, 3.5],
          ],
          'breaking',
        ],
        [
          'a number enum beside a number',
          beside('anyOf', { type: 'number' }),
          [
            [1.5, 2.5],
            [1.5, 2.5, 3.5],
          ],
          'additive',
        ],
        [
          'a mixed enum gaining a string beside a string',
          beside('anyOf', str),
          [
            ['cat', 1],
            ['cat', 1, 'dog'],
          ],
          'additive',
        ],
        [
          'a mixed enum gaining an integer beside a string',
          beside('anyOf', str),
          [
            ['cat', 1],
            ['cat', 1, 2],
          ],
          'breaking',
        ],
        // Only a primitive admits a value the enum does not list.
        ['beside another enum', beside('anyOf', { type: 'string', enum: ['x', 'y'] }), STRINGS, 'breaking'],
        ['beside a const', beside('anyOf', { const: 'zebra' }), STRINGS, 'breaking'],
        ['beside a model', beside('anyOf', object({ id: str })), STRINGS, 'breaking'],
        ['beside an array of strings', beside('anyOf', { type: 'array', items: str }), STRINGS, 'breaking'],
        // Nested unions are one list of alternatives.
        [
          'anyOf: [anyOf: [enum, boolean], string]',
          (values) => ({ anyOf: [{ anyOf: [closed(values), { type: 'boolean' }] }, str] }),
          STRINGS,
          'additive',
        ],
        [
          'anyOf: [enum, anyOf: [string, integer]]',
          (values) => ({ anyOf: [closed(values), { anyOf: [str, { type: 'integer' }] }] }),
          STRINGS,
          'additive',
        ],
        // The items of an array beside a string are closed.
        [
          'anyOf: [array of enum, string]',
          (values) => ({ anyOf: [{ type: 'array', items: closed(values) }, str] }),
          STRINGS,
          'breaking',
        ],
        [
          'an array of anyOf: [enum, string]',
          (values) => ({ type: 'array', items: open(values) }),
          STRINGS,
          'additive',
        ],
        [
          'a map of anyOf: [enum, string]',
          (values) => ({ type: 'object', additionalProperties: open(values) }),
          STRINGS,
          'additive',
        ],
      ])('%s', async (_label, form, [before, after], expected) => {
        const report = await diffAt(openapi, field, form(before), form(after));
        const [change] = enumChanges(report);

        expect(enumChanges(report)).toHaveLength(1);
        expect(change.valueChanges.map(({ kind }) => kind)).toEqual(['value-added']);
        expect(change.classification).toBe(expected);
        expect(exitOf(report)).toBe(expected === 'breaking' ? 2 : 1);
      });

      it('reads the open union under a nullable, in either spelling', async () => {
        const wrapped = (values: Value[]): Schema =>
          openapi === '3.1.0'
            ? { anyOf: [closed(values), str, { type: 'null' }] }
            : { nullable: true, anyOf: [closed(values), str] };
        const inside = (values: Value[]): Schema => ({
          anyOf: [
            openapi === '3.1.0'
              ? { type: ['string', 'null'], enum: [...values, null] }
              : { type: 'string', nullable: true, enum: [...values, null] },
            str,
          ],
        });

        expect(verdict(await diffAt(openapi, field, wrapped(CATS), wrapped(BIRDS)))).toBe(ADDITIVE);
        expect(verdict(await diffAt(openapi, field, inside(CATS), inside(BIRDS)))).toBe(ADDITIVE);
      });

      it("reads a component's own `anyOf` as the union it is", async () => {
        const component = (kind: Schema) => (values: Value[]) => ({ Kind: kind, Known: closed(values) });
        const named = async (kind: Schema) =>
          diffDocuments(
            documentOf(openapi, [[field, ref('Kind')]], component(kind)(CATS)),
            documentOf(openapi, [[field, ref('Kind')]], component(kind)(BIRDS)),
          );

        expect(verdict(await named({ anyOf: [ref('Known'), str] }))).toBe(ADDITIVE);
        expect(verdict(await named({ oneOf: [str, ref('Known')] }))).toBe(ADDITIVE);
        expect(verdict(await named({ anyOf: [ref('Known'), { type: 'integer' }] }))).toBe(BREAKING);
      });

      it('reads what a component union admits from that union alone', async () => {
        // `Kind` holds the enum beside a boolean; the string is beside `Kind`,
        // one model away, and is not read as an alternative of the enum.
        const outside = (values: Value[]) => ({
          Kind: { anyOf: [ref('Known'), { type: 'boolean' }] },
          Known: closed(values),
        });
        const site: Schema = { anyOf: [ref('Kind'), str] };
        const report = await diffDocuments(
          documentOf(openapi, [[field, site]], outside(CATS)),
          documentOf(openapi, [[field, site]], outside(BIRDS)),
        );
        expect(verdict(report)).toBe(BREAKING);

        // And a component union beside the enum admits nothing for it.
        const besideUnion = (values: Value[]) => ({
          Text: { anyOf: [str, { type: 'integer' }] },
          Known: closed(values),
        });
        const sibling: Schema = { anyOf: [ref('Known'), ref('Text')] };
        const second = await diffDocuments(
          documentOf(openapi, [[field, sibling]], besideUnion(CATS)),
          documentOf(openapi, [[field, sibling]], besideUnion(BIRDS)),
        );
        expect(verdict(second)).toBe(BREAKING);
      });
    });

    // -------------------------------------------------------------------------
    // Usage that differs between the two documents
    // -------------------------------------------------------------------------

    describe('an enum used differently in the two documents, gaining the value in the same diff', () => {
      const field = RESPONSE_SITES['a field of the response model'];
      const taken = REQUEST_SITES['a field of the request model'];
      const mood = ref('Mood');
      const added = (report: DiffReport): string => {
        const change = enumChanges(report).find(({ name }) => name === 'Mood');
        return change?.valueChanges.map(({ kind, classification }) => `${kind} ${classification}`).join(', ') ?? 'none';
      };
      const between = (before: [Place, Schema][], after: [Place, Schema][]) =>
        diffDocuments(
          documentOf(openapi, before, { Mood: closed(CATS) }),
          documentOf(openapi, after, { Mood: closed(BIRDS) }),
        );

      // The old document decides: only a client built for it can receive a
      // value it has never seen (MichaelDeBoey, #763 review, finding 1).
      it.each<[string, [Place, Schema][], [Place, Schema][], string, number]>([
        [
          'only taken → also returned closed: no old client reads it',
          [[taken, mood]],
          [
            [taken, mood],
            [field, mood],
          ],
          'value-added additive',
          1,
        ],
        [
          'only taken → also returned beside a string',
          [[taken, mood]],
          [
            [taken, mood],
            [field, asOpen(mood)],
          ],
          'value-added additive',
          1,
        ],
        [
          'referenced by nothing → returned closed: no old client reads it',
          [],
          [[field, mood]],
          'value-added additive',
          1,
        ],
        [
          'returned beside a string → returned closed: old clients read it open, and the closing breaks on its own',
          [[field, asOpen(mood)]],
          [[field, mood]],
          'value-added additive',
          2,
        ],
        [
          'returned closed → returned beside a string: old clients read it closed',
          [[field, mood]],
          [[field, asOpen(mood)]],
          'value-added breaking',
          2,
        ],
        [
          'returned closed and taken → only taken: old clients read it closed',
          [
            [field, mood],
            [taken, mood],
          ],
          [[taken, mood]],
          'value-added breaking',
          2,
        ],
        ['returned closed → referenced by nothing', [[field, mood]], [], 'value-added breaking', 2],
        [
          'only taken → still only taken, elsewhere',
          [[taken, mood]],
          [[REQUEST_SITES['a query parameter'], mood]],
          'value-added additive',
          2,
        ],
      ])('%s', async (_label, before, after, expected, exit) => {
        const report = await between(before, after);

        expect(added(report)).toBe(expected);
        expect(exitOf(report)).toBe(exit);
      });

      it('leaves the release that closes the enum breaking through the closing itself', async () => {
        const report = await between([[field, asOpen(mood)]], [[field, mood]]);

        expect(lines(report)).toEqual(['model-modified Pet: breaking ()', 'enum-modified Mood: additive (BIRD)']);
        expect(report.changes[0]).toMatchObject({
          fieldChanges: [{ kind: 'field-type-changed', fieldName: 'status', classification: 'breaking' }],
        });
      });

      // The review's two documents: `Pet`, which `getPet` returns in both,
      // gains a field of an enum that nothing referenced, or that only
      // `createPet` took, in the document that adds the value.
      it.each([
        ['referenced by nothing', false],
        ['only taken by a request', true],
      ])('reads a field a returned model gains as one no old client reads: the enum was %s', async (_label, sent) => {
        const document = (values: Value[], pet: Record<string, Schema>) =>
          documentOf(
            openapi,
            [
              [(draft, owner) => returnPet(draft, { owner, ...pet }), str],
              ...(sent ? [[taken, mood] as [Place, Schema]] : []),
            ],
            { Mood: closed(values) },
          );
        const starts = await diffDocuments(document(CATS, {}), document(BIRDS, { status: mood }));

        expect(lines(starts)).toEqual(['model-modified Pet: additive ()', 'enum-modified Mood: additive (BIRD)']);
        expect(enumChanges(starts)[0].valueChanges).toEqual([
          { kind: 'value-added', valueName: 'BIRD', classification: 'additive' },
        ]);
        expect(await exitCodeOf(document(CATS, {}), document(BIRDS, { status: mood }))).toBe(1);

        // The other way round the old document returned the enum, closed.
        const stops = await diffDocuments(document(CATS, { status: mood }), document(BIRDS, {}));
        expect(added(stops)).toBe('value-added breaking');
        expect(exitOf(stops)).toBe(2);
        // And where neither returns it, the value is additive as ever.
        expect(added(await diffDocuments(document(CATS, {}), document(BIRDS, {})))).toBe('value-added additive');
      });
    });

    // -------------------------------------------------------------------------
    // Beside other value changes
    // -------------------------------------------------------------------------

    describe('a value added beside another change to the enum', () => {
      const field = RESPONSE_SITES['a field of the response model'];
      const taken = REQUEST_SITES['a field of the request model'];

      it('classifies the added value on its own when another is removed at once', async () => {
        const replaced = async (place: Place, form: (values: Value[]) => Schema) =>
          verdict(await diffAt(openapi, place, form(['cat', 'dog']), form(['cat', 'bird'])));

        expect(await replaced(field, closed)).toBe(
          'breaking: value-added BIRD breaking (closed where the SDK reads it), value-removed DOG breaking',
        );
        expect(await replaced(field, open)).toBe('breaking: value-added BIRD additive, value-removed DOG breaking');
        expect(await replaced(taken, closed)).toBe('breaking: value-added BIRD additive, value-removed DOG breaking');
      });

      it('classifies each added value by its own kind', async () => {
        const mixed = (values: Value[]): Schema => ({ anyOf: [{ enum: values }, str] });
        const report = await diffAt(openapi, field, mixed(['cat', 1]), mixed(['cat', 1, 'dog', 2]));

        expect(verdict(report)).toBe(
          'breaking: value-added DOG additive, value-added 2 breaking (closed where the SDK reads it)',
        );
      });

      it('classifies two added values that share a name by either, in either order', async () => {
        // `2` and `'2'` are both named `2`, so one entry stands for the two:
        // the string is admitted beside a string, the number is not.
        const mixed = (values: Value[]): Schema => ({ anyOf: [{ enum: values }, str] });
        const expected = 'breaking: value-added 2 breaking (closed where the SDK reads it)';

        expect(verdict(await diffAt(openapi, field, mixed(['cat', 1]), mixed(['cat', 1, 2, '2'])))).toBe(expected);
        expect(verdict(await diffAt(openapi, field, mixed(['cat', 1]), mixed(['cat', 1, '2', 2])))).toBe(expected);
        expect(verdict(await diffAt(openapi, field, mixed(['cat', 1]), mixed(['cat', 1, '2'])))).toBe(
          'additive: value-added 2 additive',
        );
      });

      // `const` members, which carry a `deprecated` of their own, are OAS 3.1.
      it.runIf(openapi === '3.1.0')('reports a deprecated flag flipped beside it as before', async () => {
        const consts = (dogDeprecated: boolean, extra: Schema[] = []): Schema => ({
          oneOf: [{ const: 'cat' }, { const: 'dog', ...(dogDeprecated ? { deprecated: true } : {}) }, ...extra],
        });
        const report = await diffAt(openapi, field, consts(false), consts(true, [{ const: 'bird' }]));

        expect(verdict(report)).toBe(
          'breaking: value-added BIRD breaking (closed where the SDK reads it), value-deprecated-changed DOG additive (live → deprecated)',
        );
      });
    });
  },
);

// ---------------------------------------------------------------------------
// The index, on hand-built IR
// ---------------------------------------------------------------------------

describe('#762 buildEnumReadIndex and readsClosed', () => {
  const op = (over: Partial<Operation>): Operation => ({
    name: 'getPet',
    httpMethod: 'get',
    path: '/pets',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
    ...over,
  });
  const spec = (operations: Operation[], models: Model[] = [], enums: Enum[] = []): ApiSpec => ({
    name: 'test',
    version: '1.0.0',
    baseUrl: 'https://api.example.com',
    services: [{ name: 'Pets', operations }],
    models,
    enums,
    sdk: defaultSdkBehavior(),
  });
  const mood: TypeRef = { kind: 'enum', name: 'Mood' };
  const string: TypeRef = { kind: 'primitive', type: 'string' };
  const returning = (response: TypeRef, models: Model[] = []) => buildEnumReadIndex(spec([op({ response })], models));
  const kinds = (index: ReturnType<typeof buildEnumReadIndex>) =>
    ['bird', 3, 2.5].filter((value) => readsClosed(index, 'Mood', value));

  it('is closed to every value where the enum is returned bare', () => {
    expect(kinds(returning(mood))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning({ kind: 'nullable', inner: mood }))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning({ kind: 'array', items: mood }))).toEqual(['bird', 3, 2.5]);
  });

  it('is open to the values a primitive beside the enum admits, by its type', () => {
    const beside = (other: TypeRef): TypeRef => ({ kind: 'union', variants: [mood, other], compositionKind: 'anyOf' });

    expect(kinds(returning(beside(string)))).toEqual([3, 2.5]);
    expect(kinds(returning(beside({ kind: 'primitive', type: 'integer' })))).toEqual(['bird', 2.5]);
    expect(kinds(returning(beside({ kind: 'primitive', type: 'number' })))).toEqual(['bird']);
    expect(kinds(returning(beside({ kind: 'primitive', type: 'unknown' })))).toEqual([]);
    expect(kinds(returning(beside({ kind: 'primitive', type: 'boolean' })))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning(beside({ kind: 'nullable', inner: string })))).toEqual([3, 2.5]);
    expect(kinds(returning(beside({ kind: 'literal', value: 'bird' })))).toEqual(['bird', 3, 2.5]);
    // A union without a keyword is a list of alternatives too; an `allOf` narrows.
    expect(kinds(returning({ kind: 'union', variants: [mood, string] }))).toEqual([3, 2.5]);
    expect(kinds(returning({ kind: 'union', variants: [mood, string], compositionKind: 'allOf' }))).toEqual([
      'bird',
      3,
      2.5,
    ]);
  });

  it('keeps what an outer union admits through a nullable and a nested union, and drops it at an array, a map and a model', () => {
    const outer = (inner: TypeRef): TypeRef => ({ kind: 'union', variants: [inner, string], compositionKind: 'anyOf' });
    const pet: Model = { name: 'Pet', fields: [{ name: 'mood', type: mood, required: true }] };

    expect(kinds(returning(outer({ kind: 'nullable', inner: mood })))).toEqual([3, 2.5]);
    expect(
      kinds(returning(outer({ kind: 'union', variants: [mood, { kind: 'primitive', type: 'boolean' }] }))),
    ).toEqual([3, 2.5]);
    expect(kinds(returning(outer({ kind: 'array', items: mood })))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning(outer({ kind: 'map', valueType: mood })))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning(outer({ kind: 'model', name: 'Pet' }), [pet]))).toEqual(['bird', 3, 2.5]);
  });

  it('reads an `allOf` inside a union as a member that admits nothing and keeps what the union admits', () => {
    const allOf = (...variants: TypeRef[]): TypeRef => ({ kind: 'union', variants, compositionKind: 'allOf' });
    const anyOf = (...variants: TypeRef[]): TypeRef => ({ kind: 'union', variants, compositionKind: 'anyOf' });

    expect(kinds(returning(anyOf(allOf(mood, { kind: 'literal', value: 'x' }), string)))).toEqual([3, 2.5]);
    expect(kinds(returning(anyOf(mood, allOf(string, string))))).toEqual(['bird', 3, 2.5]);
    // A union inside the `allOf` is a list of alternatives again.
    expect(kinds(returning(allOf(anyOf(mood, string), { kind: 'primitive', type: 'integer' })))).toEqual([3, 2.5]);
  });

  it('reads a union once however deep it nests, without recursion', () => {
    const anyOf = (...variants: TypeRef[]): TypeRef => ({ kind: 'union', variants, compositionKind: 'anyOf' });
    let nested = anyOf(mood, { kind: 'primitive', type: 'boolean' });
    let wrapped: TypeRef = string;
    for (let depth = 0; depth < 20_000; depth += 1) {
      nested = anyOf(nested, { kind: 'literal', value: depth });
      wrapped = { kind: 'nullable', inner: wrapped };
    }

    expect(kinds(returning(nested))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning(anyOf(nested, string)))).toEqual([3, 2.5]);
    expect(kinds(returning(anyOf(mood, wrapped)))).toEqual([3, 2.5]);
    // Under a model only one document has, which the base's walk met too:
    // the new document's is walked for its direction, the old one's for the
    // enum as well.
    const deep: Model = { name: 'Deep', fields: [{ name: 'value', type: nested, required: false }] };
    const moods = (...values: string[]): Enum[] => [
      { name: 'Mood', values: values.map((value) => ({ name: value.toUpperCase(), value })) },
    ];
    const without = (enums: Enum[]) => spec([op({})], [], enums);
    const withDeep = (enums: Enum[]) =>
      spec([op({}), op({ name: 'getDeep', path: '/deep', response: { kind: 'model', name: 'Deep' } })], [deep], enums);
    const changes = (oldSpec: ApiSpec, newSpec: ApiSpec) =>
      diffSpecs(oldSpec, newSpec).changes.map(({ kind, classification }) => `${kind} ${classification}`);

    expect(changes(without(moods('calm')), withDeep(moods('calm', 'bold')))).toEqual([
      'model-added additive',
      'enum-modified additive',
      'operation-added additive',
    ]);
    expect(changes(withDeep(moods('calm')), without(moods('calm', 'bold')))).toEqual([
      'model-removed breaking',
      'enum-modified breaking',
      'operation-removed breaking',
    ]);
  });

  it('takes as many seeds as an operation has parameters and a union as many variants', () => {
    const queryParams = Array.from({ length: 200_000 }, (_, at) => ({ name: `p${at}`, type: string, required: false }));
    const variants: TypeRef[] = Array.from({ length: 200_000 }, (_, at) => ({ kind: 'literal', value: at }));
    const wide = spec([op({ queryParams, response: { kind: 'union', variants: [...variants, mood] } })]);

    expect(buildDirectionIndex(wide, wide).size).toBe(0);
    expect(kinds(buildEnumReadIndex(wide))).toEqual(['bird', 3, 2.5]);
  });

  it("reads a named union's variants as alternatives, and its fields on their own", () => {
    const kind: Model = { name: 'Kind', fields: [], variants: [mood, string], compositionKind: 'anyOf' };
    const both: Model = { ...kind, fields: [{ name: 'fallback', type: mood, required: false }] };

    expect(kinds(returning({ kind: 'model', name: 'Kind' }, [kind]))).toEqual([3, 2.5]);
    expect(kinds(returning({ kind: 'model', name: 'Kind' }, [both]))).toEqual(['bird', 3, 2.5]);
  });

  it("does not follow a map's key type, which the parser never writes and the model index never followed", () => {
    const key: Model = { name: 'Key', fields: [] };
    const keyed = (keyType: TypeRef): TypeRef => ({ kind: 'map', valueType: string, keyType });

    expect(kinds(returning(keyed(mood)))).toEqual([]);
    expect(
      directionOf(buildDirectionIndex(spec([op({ response: keyed({ kind: 'model', name: 'Key' }) })], [key])), 'Key'),
    ).toBe('unknown');
  });

  it('does not follow a `writeOnly` field, which no response carries', () => {
    const pet = (...fields: Model['fields']): Model => ({ name: 'Pet', fields });
    const petRef: TypeRef = { kind: 'model', name: 'Pet' };
    const secretRef: TypeRef = { kind: 'model', name: 'Secret' };
    const secret: Model = { name: 'Secret', fields: [{ name: 'mood', type: mood, required: false }] };
    const written = { name: 'secret', type: mood, required: false, writeOnly: true };

    expect(kinds(returning(petRef, [pet(written)]))).toEqual([]);
    // Nor a model behind one, with everything it leads to.
    expect(kinds(returning(petRef, [pet({ ...written, type: secretRef }), secret]))).toEqual([]);
    // The same enum on another field the response does carry: closed wins.
    expect(kinds(returning(petRef, [pet(written, { name: 'mood', type: mood, required: false })]))).toEqual([
      'bird',
      3,
      2.5,
    ]);
    // `readOnly` is what a response does carry, and `writeOnly: false` is no flag.
    expect(kinds(returning(petRef, [pet({ ...written, writeOnly: false, readOnly: true })]))).toEqual(['bird', 3, 2.5]);
    // A list envelope's field is a field too.
    const listed = op({
      response: { kind: 'array', items: string },
      pagination: { strategy: 'cursor', param: 'after', itemType: string, envelopeFields: [written] },
    });
    expect(kinds(buildEnumReadIndex(spec([listed])))).toEqual([]);
  });

  it('leaves the model index reading no access flag', () => {
    const secret: Model = { name: 'Secret', fields: [] };
    const pet: Model = {
      name: 'Pet',
      fields: [{ name: 'secret', type: { kind: 'model', name: 'Secret' }, required: false, writeOnly: true }],
    };
    const index = buildDirectionIndex(spec([op({ response: { kind: 'model', name: 'Pet' } })], [pet, secret]));

    expect(directionOf(index, 'Secret')).toBe('response');
  });

  it("follows the models an inline union's discriminator names, variants or not, as a dispatcher model's", () => {
    const dog: Model = { name: 'Dog', fields: [{ name: 'mood', type: mood, required: false }] };
    const cat: Model = { name: 'Cat', fields: [] };
    const dispatch = (over: Partial<Extract<TypeRef, { kind: 'union' }>> = {}): TypeRef => ({
      kind: 'union',
      variants: [{ kind: 'model', name: 'Cat' }],
      compositionKind: 'oneOf',
      discriminator: { property: 'type', mapping: { cat: 'Cat', dog: 'Dog', none: 'Missing' } },
      ...over,
    });
    const models = [cat, dog];

    expect(kinds(returning(dispatch(), models))).toEqual(['bird', 3, 2.5]);
    // Nested in another union, under a nullable, and on an `allOf`.
    const nested: TypeRef = { kind: 'union', variants: [{ kind: 'nullable', inner: dispatch() }, string] };
    expect(kinds(returning(nested, models))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning(dispatch({ compositionKind: 'allOf' }), models))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning(dispatch({ discriminator: undefined }), models))).toEqual([]);
    // A target is a model's name or leads nowhere, whatever it holds.
    for (const target of ['pet_dog', '', '__proto__', 'A'.repeat(100_000)]) {
      const spelled = dispatch({ discriminator: { property: 'type', mapping: { dog: target } } });
      expect(kinds(returning(spelled, [cat, { ...dog, name: 'PetDog' }]))).toEqual([]);
    }
    // The model index reaches the same model through the same walk.
    const index = (response: TypeRef) => buildDirectionIndex(spec([op({ response })], models));
    expect(directionOf(index(dispatch()), 'Dog')).toBe('response');
    expect(directionOf(index(dispatch({ discriminator: undefined })), 'Dog')).toBe('unknown');
  });

  it('has no entry for an enum only a request takes, or that nothing reaches', () => {
    const index = buildEnumReadIndex(
      spec([op({ requestBody: mood, queryParams: [{ name: 'mood', type: mood, required: false }] })]),
    );

    expect(index.has('Mood')).toBe(false);
    expect(kinds(index)).toEqual([]);
    expect(kinds(buildEnumReadIndex(spec([])))).toEqual([]);
    expect(readsClosed(undefined, 'Mood', 'bird')).toBe(false);
  });

  it('is read from the baseline alone: only a client built for it can receive a value it has never seen', () => {
    const moods = (...values: string[]): Enum[] => [
      { name: 'Mood', values: values.map((value) => ({ name: value.toUpperCase(), value })) },
    ];
    const openly = (enums: Enum[]) =>
      spec([op({ response: { kind: 'union', variants: [mood, string], compositionKind: 'anyOf' } })], [], enums);
    const closedly = (enums: Enum[]) => spec([op({ response: mood })], [], enums);
    const added = (oldSpec: ApiSpec, newSpec: ApiSpec) =>
      diffSpecs(oldSpec, newSpec)
        .changes.filter((change): change is EnumModified => change.kind === 'enum-modified')
        .flatMap(({ valueChanges }) => valueChanges.map(({ classification }) => classification));

    expect(kinds(buildEnumReadIndex(openly([])))).toEqual([3, 2.5]);
    expect(kinds(buildEnumReadIndex(closedly([])))).toEqual(['bird', 3, 2.5]);
    // Read open by old clients, closed only from the new document on.
    expect(added(openly(moods('calm')), closedly(moods('calm', 'bold')))).toEqual(['additive']);
    // Read closed by old clients, whatever the new document does with it.
    expect(added(closedly(moods('calm')), openly(moods('calm', 'bold')))).toEqual(['breaking']);
    expect(added(closedly(moods('calm')), spec([op({})], [], moods('calm', 'bold')))).toEqual(['breaking']);
    expect(added(spec([op({})], [], moods('calm')), closedly(moods('calm', 'bold')))).toEqual(['additive']);
  });

  it("follows the baseline's own models, not the fields the new document gives them", () => {
    const moods = (...values: string[]): Enum[] => [
      { name: 'Mood', values: values.map((value) => ({ name: value.toUpperCase(), value })) },
    ];
    const bare: Model = { name: 'Pet', fields: [] };
    const carrying: Model = { name: 'Pet', fields: [{ name: 'mood', type: mood, required: false }] };
    const returningPet = (pet: Model, enums: Enum[] = []) =>
      spec([op({ response: { kind: 'model', name: 'Pet' } })], [pet], enums);
    const added = (oldSpec: ApiSpec, newSpec: ApiSpec) =>
      diffSpecs(oldSpec, newSpec)
        .changes.filter((change): change is EnumModified => change.kind === 'enum-modified')
        .flatMap(({ valueChanges }) => valueChanges.map(({ classification }) => classification));

    expect(kinds(buildEnumReadIndex(returningPet(bare)))).toEqual([]);
    expect(kinds(buildEnumReadIndex(returningPet(carrying)))).toEqual(['bird', 3, 2.5]);
    expect(added(returningPet(bare, moods('calm')), returningPet(carrying, moods('calm', 'bold')))).toEqual([
      'additive',
    ]);
    expect(added(returningPet(carrying, moods('calm')), returningPet(bare, moods('calm', 'bold')))).toEqual([
      'breaking',
    ]);
  });

  it('terminates on models that reference one another', () => {
    const node: Model = {
      name: 'Node',
      fields: [
        { name: 'next', type: { kind: 'model', name: 'Node' }, required: false },
        { name: 'mood', type: mood, required: true },
      ],
    };
    const tree: Model = {
      name: 'Tree',
      fields: [],
      variants: [{ kind: 'array', items: { kind: 'model', name: 'Tree' } }, mood, string],
      compositionKind: 'anyOf',
    };

    expect(kinds(returning({ kind: 'model', name: 'Node' }, [node]))).toEqual(['bird', 3, 2.5]);
    expect(kinds(returning({ kind: 'model', name: 'Tree' }, [tree]))).toEqual([3, 2.5]);
  });

  it('classifies an enum that gains 50,000 values at once in one pass over them', () => {
    // Read once per enum, not once per added name: a scan of every value for
    // each of them took 13 seconds here (Greptile, #763).
    const moods = (count: number): Enum => ({
      name: 'Mood',
      values: Array.from({ length: count }, (_, at) => ({ name: `V_${at}`, value: `v_${at}` })),
    });
    const added = (operation: Operation) => {
      const [change] = diffSpecs(spec([operation], [], [moods(2)]), spec([operation], [], [moods(50_002)])).changes;
      if (change.kind !== 'enum-modified') throw new Error(`expected enum-modified, got ${change.kind}`);
      return change.valueChanges.reduce<Record<string, number>>(
        (counts, { kind, classification }) => ({
          ...counts,
          [`${kind} ${classification}`]: 1 + (counts[`${kind} ${classification}`] ?? 0),
        }),
        {},
      );
    };

    expect(added(op({ requestBody: mood }))).toEqual({ 'value-added additive': 50_000 });
    expect(added(op({ response: mood }))).toEqual({ 'value-added breaking': 50_000 });
    expect(added(op({ response: { kind: 'union', variants: [mood, string] } }))).toEqual({
      'value-added additive': 50_000,
    });
  });

  it('classifies through diffSpecs on hand-built IR, and leaves a spec without operations additive', () => {
    const moods = (...values: string[]): Enum => ({
      name: 'Mood',
      values: values.map((value) => ({ name: value.toUpperCase(), value })),
    });
    const returned = (enums: Enum[]) => spec([op({ response: mood })], [], enums);
    const unused = (enums: Enum[]) => spec([], [], enums);
    const classify = (oldSpec: ApiSpec, newSpec: ApiSpec) =>
      diffSpecs(oldSpec, newSpec).changes.map(({ classification }) => classification);

    expect(classify(returned([moods('calm')]), returned([moods('calm', 'bold')]))).toEqual(['breaking']);
    expect(classify(unused([moods('calm')]), unused([moods('calm', 'bold')]))).toEqual(['additive']);
  });
});
