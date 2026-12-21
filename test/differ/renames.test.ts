/**
 * Issue #868: `oagen diff` reported a model that only changed its name as
 * a breaking `model-removed` and a `model-added`. A reader had to pair the
 * two, and a `diff.allow` entry approved a removal without the new name.
 *
 * `detectRenames` pairs the two names from the places that the documents
 * share. `diffModels` and `diffEnums` then report one `model-renamed` or
 * one `enum-renamed` change.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffApprovalsFail, explainDiffApprovals } from '../../src/differ/approvals.js';
import { diffModels } from '../../src/differ/models.js';
import { detectRenames } from '../../src/differ/renames.js';
import { documentTypes, oneShape } from '../../src/differ/shapes.js';
import type { DiffConfig, DiffReport } from '../../src/differ/types.js';
import { diffCommand } from '../../src/cli/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';
import type { ApiSpec, Callback, Enum, Model, Operation, TypeRef, Webhook } from '../../src/ir/types.js';

type Schema = Record<string, unknown>;
type Schemas = Record<string, Schema>;

let dir: string | undefined;
let written = 0;
afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

/** Writes an OpenAPI document to the temporary directory of this file and returns its path. */
async function writeSpec(doc: unknown): Promise<string> {
  dir ??= await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-868-'));
  const file = path.join(dir, `${written++}.json`);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** `diffSpecs` for two documents. The warnings of the parser are not shown. */
async function diffDocuments(oldDoc: unknown, newDoc: unknown): Promise<DiffReport> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return diffSpecs(await parseSpec(await writeSpec(oldDoc)), await parseSpec(await writeSpec(newDoc)));
  } finally {
    warn.mockRestore();
  }
}

/** The exit code and the report of `oagen diff` for two documents, with the `diff` section when one is given. */
async function run(oldDoc: unknown, newDoc: unknown, diff?: DiffConfig): Promise<{ exit: number; report: any }> {
  const [oldPath, newPath] = [await writeSpec(oldDoc), await writeSpec(newDoc)];
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const silenced = (['warn', 'error'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
  try {
    const error = (await diffCommand({ old: oldPath, new: newPath, diff }).catch((e: unknown) => e)) as {
      exitCode: number;
    };
    return { exit: error.exitCode, report: JSON.parse(String(log.mock.calls.at(-1)?.[0])) };
  } finally {
    log.mockRestore();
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
const document = (schemas: Schemas, paths: Schema = getPet, openapi = '3.1.0') => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths,
  components: { schemas },
});

/** The `owner` of the issue, and a `Pet` with the given properties beside `id`. */
const owner = object({ name: string });
const pet = (properties: Record<string, Schema>): Schema => object({ id: string, ...properties });

/** Each change of a report as one line. A rename shows its two names. */
const lines = ({ changes }: DiffReport): string[] =>
  changes.map((change) => {
    const name =
      'oldName' in change
        ? `${change.oldName} → ${change.newName}`
        : 'name' in change
          ? change.name
          : 'operationName' in change
            ? change.operationName
            : '';
    return `${change.kind} ${name} (${change.classification})`;
  });

describe('#868 the documents of the issue', () => {
  const inline = document({ Pet: pet({ owner }) });
  const component = document({ Pet: pet({ owner: ref('Owner') }), Owner: owner });
  const renamed = document({ Pet: pet({ owner: ref('PetOwner') }), PetOwner: owner });

  it.each([
    ['a component with a new name', component, renamed, 'Owner', 'PetOwner'],
    ['the new name changed back', renamed, component, 'PetOwner', 'Owner'],
    ['an inline object moved to a component', inline, component, 'PetOwner', 'Owner'],
    ['a component moved back inline', component, inline, 'Owner', 'PetOwner'],
  ])('%s is one breaking model-renamed, and the command exits 2', async (_label, before, after, oldName, newName) => {
    const { exit, report } = await run(before, after);
    expect(exit).toBe(2);
    // The additive `field-type-changed` of #867 stays beside the rename:
    // an emitter writes another type name at the field.
    expect(report.changes).toEqual([
      { kind: 'model-renamed', oldName, newName, classification: 'breaking', approval: null },
      {
        kind: 'model-modified',
        name: 'Pet',
        approval: null,
        variantChanges: [],
        fieldChanges: [
          {
            kind: 'field-type-changed',
            fieldName: 'owner',
            classification: 'additive',
            details: `type renamed from ${oldName} to ${newName}`,
          },
        ],
        deprecatedChanged: false,
        classification: 'additive',
      },
    ]);
    expect(report.summary).toEqual({
      added: 0,
      removed: 0,
      renamed: 1,
      modified: 1,
      breaking: 1,
      additive: 1,
      behaviorChanges: 0,
      approvedBreaking: 0,
      unapprovedBreaking: 1,
    });
  });

  it('gives the same result for OpenAPI 3.0.3', async () => {
    const [before, after] = [
      document({ Pet: pet({ owner: ref('Owner') }), Owner: owner }, getPet, '3.0.3'),
      document({ Pet: pet({ owner }) }, getPet, '3.0.3'),
    ];
    expect(lines(await diffDocuments(before, after))).toEqual([
      'model-renamed Owner → PetOwner (breaking)',
      'model-modified Pet (additive)',
    ]);
  });

  it('reports an enum that only changed its name as one breaking enum-renamed', async () => {
    const status: Schema = { type: 'string', enum: ['active', 'gone'] };
    const before = document({ Pet: pet({ status: ref('Status') }), Status: status });
    const after = document({ Pet: pet({ status: ref('PetStatus') }), PetStatus: status });
    const inlineEnum = document({ Pet: pet({ status }) });
    expect(lines(await diffDocuments(before, after))).toEqual([
      'model-modified Pet (additive)',
      'enum-renamed Status → PetStatus (breaking)',
    ]);
    // The parser derives `PetStatus` for the inline enum.
    expect(lines(await diffDocuments(inlineEnum, before))).toEqual([
      'model-modified Pet (additive)',
      'enum-renamed PetStatus → Status (breaking)',
    ]);
    expect((await run(before, after)).exit).toBe(2);
  });
});

describe('#868 which pairs are a rename', () => {
  const fields = (properties: Record<string, Schema>, schemas: Schemas, paths: Schema = getPet) =>
    document({ Pet: pet(properties), ...schemas }, paths);
  /** The changes of a diff and of the reverse diff, without the `model-modified` of `Pet`. */
  const both = async (before: unknown, after: unknown): Promise<{ forward: string[]; backward: string[] }> => {
    const others = (report: DiffReport): string[] => lines(report).filter((line) => !line.startsWith('model-modified'));
    return {
      forward: others(await diffDocuments(before, after)),
      backward: others(await diffDocuments(after, before)),
    };
  };

  it('keeps the pair for a renamed model that also changed', async () => {
    const withEmail = object({ name: string, email: string }, ['name']);
    expect(
      await both(
        fields({ owner: ref('Owner') }, { Owner: owner }),
        fields({ owner: ref('PetOwner') }, { PetOwner: withEmail }),
      ),
    ).toEqual({
      forward: ['model-added PetOwner (additive)', 'model-removed Owner (breaking)'],
      backward: ['model-added Owner (additive)', 'model-removed PetOwner (breaking)'],
    });
  });

  it('keeps the pairs when two old models are in the place of one new model, and the reverse', async () => {
    expect(
      await both(
        fields({ owner: ref('Owner'), keeper: ref('Keeper') }, { Owner: owner, Keeper: owner }),
        fields({ owner: ref('Person'), keeper: ref('Person') }, { Person: owner }),
      ),
    ).toEqual({
      forward: ['model-added Person (additive)', 'model-removed Owner (breaking)', 'model-removed Keeper (breaking)'],
      backward: ['model-added Owner (additive)', 'model-added Keeper (additive)', 'model-removed Person (breaking)'],
    });
  });

  it('keeps the pair for a component that nothing refers to', async () => {
    expect(await both(fields({}, { Spare: owner }), fields({}, { Unused: owner }))).toEqual({
      forward: ['model-added Unused (additive)', 'model-removed Spare (breaking)'],
      backward: ['model-added Spare (additive)', 'model-removed Unused (breaking)'],
    });
  });

  it('gives each of two renames of one shape its own new name, from the place of each', async () => {
    // The four models are one shape. The order of the components is crossed.
    expect(
      await both(
        fields({ owner: ref('Owner'), vet: ref('Vet') }, { Vet: owner, Owner: owner }),
        fields({ vet: ref('PetVet'), owner: ref('PetOwner') }, { PetOwner: owner, PetVet: owner }),
      ),
    ).toEqual({
      forward: ['model-renamed Vet → PetVet (breaking)', 'model-renamed Owner → PetOwner (breaking)'],
      backward: ['model-renamed PetOwner → Owner (breaking)', 'model-renamed PetVet → Vet (breaking)'],
    });
  });

  it('reads through a renamed model to the models and the enums that it names', async () => {
    const withAddress = (address: string): Schema =>
      object({ name: string, address: ref(address), kind: { type: 'string', enum: ['person', 'shelter'] } });
    const address = object({ city: string });
    expect(
      await both(
        fields({ owner: ref('Owner') }, { Owner: withAddress('Address'), Address: address }),
        fields({ owner: ref('PetOwner') }, { PetOwner: withAddress('Location'), Location: address }),
      ),
    ).toEqual({
      // `Address` is only in `Owner`. The parser names the inline enum after its model.
      forward: [
        'model-renamed Owner → PetOwner (breaking)',
        'model-renamed Address → Location (breaking)',
        'enum-renamed OwnerKind → PetOwnerKind (breaking)',
      ],
      backward: [
        'model-renamed PetOwner → Owner (breaking)',
        'model-renamed Location → Address (breaking)',
        'enum-renamed PetOwnerKind → OwnerKind (breaking)',
      ],
    });
  });

  it('terminates on a renamed model that names itself, and on two that name each other', async () => {
    const node = (next: string): Schema => object({ id: string, next: ref(next) }, ['id']);
    expect(
      await both(
        fields({ node: ref('Node') }, { Node: node('Node') }),
        fields({ node: ref('Item') }, { Item: node('Item') }),
      ),
    ).toEqual({
      forward: ['model-renamed Node → Item (breaking)'],
      backward: ['model-renamed Item → Node (breaking)'],
    });
    expect(
      await both(
        fields({ a: ref('A') }, { A: node('B'), B: node('A') }),
        fields({ a: ref('A2') }, { A2: node('B2'), B2: node('A2') }),
      ),
    ).toEqual({
      forward: ['model-renamed A → A2 (breaking)', 'model-renamed B → B2 (breaking)'],
      backward: ['model-renamed A2 → A (breaking)', 'model-renamed B2 → B (breaking)'],
    });
  });

  // #390: two names that the two documents declare are not a rename.
  it('reports no rename for a field moved between two models that the two documents declare', async () => {
    const schemas = { Owner: owner, OwnerCopy: owner };
    expect(await both(fields({ owner: ref('Owner') }, schemas), fields({ owner: ref('OwnerCopy') }, schemas))).toEqual({
      forward: [],
      backward: [],
    });
  });

  it('reports a rename when the old model had a second place that the new document does not have', async () => {
    const getOwner = (name: string): Schema => ({
      ...getPet,
      '/pets/owner': {
        get: { operationId: 'getOwner', responses: { '200': { description: 'OK', ...json(ref(name)) } } },
      },
    });
    // A field of the same model, and an operation.
    expect(
      await both(
        fields({ owner: ref('Owner'), spare: ref('Owner') }, { Owner: owner }),
        fields({ owner: ref('Keeper') }, { Keeper: owner }),
      ),
    ).toEqual({
      forward: ['model-renamed Owner → Keeper (breaking)'],
      backward: ['model-renamed Keeper → Owner (breaking)'],
    });
    expect(
      await both(
        fields({ owner: ref('Owner') }, { Owner: owner }, getOwner('Owner')),
        fields({ owner: ref('Keeper') }, { Keeper: owner }),
      ),
    ).toEqual({
      forward: ['model-renamed Owner → Keeper (breaking)', 'operation-removed getOwner (breaking)'],
      backward: ['model-renamed Keeper → Owner (breaking)', 'operation-added getOwner (additive)'],
    });
    // The operation was the only place of the model: no place is in the two documents.
    expect(await both(fields({}, { Owner: owner }, getOwner('Owner')), fields({}, { Keeper: owner }))).toEqual({
      forward: [
        'model-added Keeper (additive)',
        'model-removed Owner (breaking)',
        'operation-removed getOwner (breaking)',
      ],
      backward: [
        'model-added Owner (additive)',
        'model-removed Keeper (breaking)',
        'operation-added getOwner (additive)',
      ],
    });
  });

  it('keeps the pair when a place has another wrapper around the new name', async () => {
    const list: Schema = { type: 'array', items: ref('Keeper') };
    const pair = {
      forward: ['model-added Keeper (additive)', 'model-removed Owner (breaking)'],
      backward: ['model-added Owner (additive)', 'model-removed Keeper (breaking)'],
    };
    expect(
      await both(fields({ owner: ref('Owner') }, { Owner: owner }), fields({ owner: list }, { Keeper: owner })),
    ).toEqual(pair);
    // One place has the new name, and a second place has another wrapper.
    expect(
      await both(
        fields({ owner: ref('Owner'), spare: ref('Owner') }, { Owner: owner }),
        fields({ owner: ref('Keeper'), spare: list }, { Keeper: owner }),
      ),
    ).toEqual(pair);
  });

  it('keeps the pair when the new name is also in the place of a model that stays', async () => {
    const getVet = {
      ...getPet,
      '/vets': { get: { operationId: 'getVet', responses: { '200': { description: 'OK', ...json(ref('Vet')) } } } },
    };
    expect(
      await both(
        fields({ owner: ref('Owner'), vet: ref('Vet') }, { Owner: owner, Vet: owner }, getVet),
        fields({ owner: ref('Keeper'), vet: ref('Keeper') }, { Keeper: owner, Vet: owner }, getVet),
      ),
    ).toEqual({
      forward: ['model-added Keeper (additive)', 'model-removed Owner (breaking)'],
      backward: ['model-added Owner (additive)', 'model-removed Keeper (breaking)'],
    });
  });

  it('reads a renamed variant of a union whose keyword, variants or order also changed', async () => {
    const renamedUnder = async (before: Schema, after: Schema): Promise<string[]> =>
      (await both(fields({ owner: before }, { Owner: owner }), fields({ owner: after }, { Keeper: owner }))).forward;
    const rename = ['model-renamed Owner → Keeper (breaking)'];
    expect(await renamedUnder({ anyOf: [ref('Owner'), string] }, { oneOf: [ref('Keeper'), string] })).toEqual(rename);
    expect(
      await renamedUnder({ oneOf: [ref('Owner'), string] }, { oneOf: [ref('Keeper'), string, { type: 'integer' }] }),
    ).toEqual(rename);
    expect(await renamedUnder({ oneOf: [ref('Owner'), string] }, { oneOf: [string, ref('Keeper')] })).toEqual(rename);
  });

  it('reads a media type parameter edit that renames the model of a secondary body', async () => {
    const report = (version: number) =>
      document(
        { Pet: pet({}) },
        {
          '/pets/{petId}': {
            get: {
              operationId: 'getPet',
              parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
              responses: {
                '200': {
                  description: 'OK',
                  content: {
                    'application/json': { schema: ref('Pet') },
                    'application/yaml': { schema: object({ a: string }) },
                    [`application/yaml; version=${version}`]: { schema: object({ b: string }) },
                  },
                },
              },
            },
          },
        },
      );
    expect(lines(await diffDocuments(report(1), report(3)))).toEqual([
      'model-renamed GetPetApplicationYamlVersion1Response → GetPetApplicationYamlVersion3Response (breaking)',
      'operation-modified getPet (additive)',
    ]);
  });
});

/**
 * The body that the IR selects for an operation (`response`, `requestBody`)
 * can be the body of another status code, or of another media type, in the
 * other document. The place of a body is its response entry and its media
 * type, as the differ pairs them (`pairContentEntries`,
 * `pairMediaTypeBodies`). The two selected bodies are one place only when
 * the pairs do not give another place for one of them (Greptile, #912
 * review round 1).
 */
describe('#868 a body is read at its response entry and at its media type', () => {
  const form = 'application/x-www-form-urlencoded';
  const answer = (schema: Schema) => ({ description: 'OK', ...json(schema) });
  const content = (bodies: Record<string, Schema>) => ({
    content: Object.fromEntries(Object.entries(bodies).map(([mediaType, schema]) => [mediaType, { schema }])),
  });
  /** `createPet` with the given responses, and with the request body when one is given. */
  const createPet = (responses: Schema, requestBody?: Schema): Schema => ({
    '/pets': { post: { operationId: 'createPet', ...(requestBody ? { requestBody } : {}), responses } },
  });
  const noContent = { '204': { description: 'No Content' } };
  const thing = object({ id: string });
  /** The model changes of a diff and of the reverse diff. */
  const models = async (before: unknown, after: unknown): Promise<{ forward: string[]; backward: string[] }> => {
    const named = (report: DiffReport): string[] =>
      lines(report).filter((line) => /^model-(renamed|removed|added) /.test(line));
    return { forward: named(await diffDocuments(before, after)), backward: named(await diffDocuments(after, before)) };
  };
  const renamed = {
    forward: ['model-renamed Owner → Keeper (breaking)'],
    backward: ['model-renamed Keeper → Owner (breaking)'],
  };
  const pair = {
    forward: ['model-added Keeper (additive)', 'model-removed Owner (breaking)'],
    backward: ['model-added Owner (additive)', 'model-removed Keeper (breaking)'],
  };

  it('finds the rename when the new document adds a response that the IR selects in its place', async () => {
    // The IR selects the `200` of the new document. The `201` still holds the model.
    expect(
      await models(
        document({ Owner: owner }, createPet({ '201': answer(ref('Owner')) })),
        document({ Keeper: owner }, createPet({ '200': answer(string), '201': answer(ref('Keeper')) })),
      ),
    ).toEqual(renamed);
  });

  it('finds the rename when the new document adds a request media type that the IR selects in its place', async () => {
    // The IR selects the JSON body of the new document. The form body still holds the model.
    expect(
      await models(
        document({ Owner: owner, Thing: thing }, createPet(noContent, content({ [form]: ref('Owner') }))),
        document(
          { Keeper: owner, Thing: thing },
          createPet(noContent, content({ 'application/json': ref('Thing'), [form]: ref('Keeper') })),
        ),
      ),
    ).toEqual(renamed);
  });

  it('finds the rename for the payload of a webhook in the same way', async () => {
    const hook = (bodies: Record<string, Schema>) => ({
      petAdopted: { post: { requestBody: content(bodies), responses: { '200': { description: 'OK' } } } },
    });
    expect(
      await models(
        { ...document({ Owner: owner, Thing: thing }, {}), webhooks: hook({ [form]: ref('Owner') }) },
        {
          ...document({ Keeper: owner, Thing: thing }, {}),
          webhooks: hook({ 'application/json': ref('Thing'), [form]: ref('Keeper') }),
        },
      ),
    ).toEqual(renamed);
  });

  it('reads a lone response that moved to another status code, and a body that moved to another media type, as one place', async () => {
    expect(
      await models(
        document({ Owner: owner }, createPet({ '201': answer(ref('Owner')) })),
        document({ Keeper: owner }, createPet({ '200': answer(ref('Keeper')) })),
      ),
    ).toEqual(renamed);
    expect(
      await models(
        document({ Owner: owner }, createPet(noContent, content({ [form]: ref('Owner') }))),
        document({ Keeper: owner }, createPet(noContent, content({ 'application/json': ref('Keeper') }))),
      ),
    ).toEqual(renamed);
  });

  it('keeps the pair when another type is in the place of the old model, and the new model is in a new place', async () => {
    // The `201` holds a string now.
    expect(
      await models(
        document({ Owner: owner }, createPet({ '201': answer(ref('Owner')) })),
        document({ Keeper: owner }, createPet({ '200': answer(ref('Keeper')), '201': answer(string) })),
      ),
    ).toEqual(pair);
    // The form body holds `Thing` now.
    expect(
      await models(
        document({ Owner: owner, Thing: thing }, createPet(noContent, content({ [form]: ref('Owner') }))),
        document(
          { Keeper: owner, Thing: thing },
          createPet(noContent, content({ 'application/json': ref('Keeper'), [form]: ref('Thing') })),
        ),
      ),
    ).toEqual(pair);
  });

  it('keeps the pair when the response of the old model is gone beside a response that stays', async () => {
    // `200` + `202` → `201` + `202`: the differ does not pair the `200` with the `201` (#408).
    expect(
      await models(
        document(
          { Owner: owner, Thing: thing },
          createPet({ '200': answer(ref('Owner')), '202': answer(ref('Thing')) }),
        ),
        document(
          { Keeper: owner, Thing: thing },
          createPet({ '201': answer(ref('Keeper')), '202': answer(ref('Thing')) }),
        ),
      ),
    ).toEqual(pair);
  });
});

// --- Hand-built IR: each place that holds a type -----------------------------

const text: TypeRef = { kind: 'primitive', type: 'string' };
const model = (name: string): TypeRef => ({ kind: 'model', name });
const enumOf = (name: string): TypeRef => ({ kind: 'enum', name });
const shaped = (name: string): Model => ({ name, fields: [{ name: 'name', type: text, required: true }] });
const valued = (name: string): Enum => ({ name, values: [{ name: 'active', value: 'active' }] });
const spec = (parts: Partial<ApiSpec>): ApiSpec => ({
  name: 'Test',
  version: '1',
  baseUrl: '',
  services: [],
  webhooks: [],
  models: [],
  enums: [],
  sdk: defaultSdkBehavior(),
  ...parts,
});
const operation = (parts: Partial<Operation> = {}): Operation => ({
  name: 'getPet',
  httpMethod: 'get',
  path: '/pets',
  pathParams: [],
  queryParams: [],
  headerParams: [],
  response: text,
  responseStatusCode: 200,
  errors: [],
  injectIdempotencyKey: false,
  ...parts,
});
const serving = (parts: Partial<Operation>): Partial<ApiSpec> => ({
  services: [{ name: 'Pets', operations: [operation(parts)] }],
});
const webhook = (parts: Partial<Webhook> = {}): Webhook => ({
  name: 'petAdopted',
  httpMethod: 'post',
  headerParams: [],
  queryParams: [],
  responses: [{ statusCode: 200 }],
  ...parts,
});
const callback = (parts: Partial<Callback> = {}): Callback => ({
  ...webhook({ name: 'onEvent' }),
  expression: '{$request.body#/url}',
  ...parts,
});
const param = (type: TypeRef) => ({ name: 'filter', type, required: false });

/** The renames between two specs, as two plain objects. */
const renamesOf = (
  before: ApiSpec,
  after: ApiSpec,
): { models: Record<string, string>; enums: Record<string, string> } => {
  const found = detectRenames(before, after, { old: documentTypes(before), new: documentTypes(after) });
  return { models: Object.fromEntries(found.models), enums: Object.fromEntries(found.enums) };
};

/** Each place that can hold a type of any kind: the parts of a spec that holds `type` there. */
const PLACES: Array<[string, (type: TypeRef) => Partial<ApiSpec>]> = [
  ['a model field', (type) => ({ models: [{ name: 'Pet', fields: [{ name: 'owner', type, required: true }] }] })],
  ['a variant of a named union', (type) => ({ models: [{ name: 'Pet', fields: [], variants: [text, type] }] })],
  ['a path parameter', (type) => serving({ pathParams: [param(type)] })],
  ['a query parameter', (type) => serving({ queryParams: [param(type)] })],
  ['a header parameter', (type) => serving({ headerParams: [param(type)] })],
  ['a cookie parameter', (type) => serving({ cookieParams: [param(type)] })],
  ['a query parameter that the body owns', (type) => serving({ bodyOwnedQueryParams: [param(type)] })],
  ['a request body', (type) => serving({ requestBody: type })],
  [
    'a request body of a second media type',
    (type) =>
      serving({
        requestBody: text,
        requestBodyContentTypes: ['text/plain', 'application/xml'],
        requestBodyContents: [
          { contentType: 'text/plain', type: text },
          { contentType: 'application/xml', type },
        ],
      }),
  ],
  ['a response', (type) => serving({ response: type })],
  [
    'a response body of a second media type',
    (type) =>
      serving({
        responseContentTypes: ['text/plain', 'application/xml'],
        responseContents: [
          { contentType: 'text/plain', type: text },
          { contentType: 'application/xml', type },
        ],
      }),
  ],
  [
    'a second success response',
    (type) =>
      serving({
        successResponses: [
          { statusCode: 200, type: text },
          { statusCode: 202, type },
        ],
      }),
  ],
  ['an error response', (type) => serving({ errors: [{ statusCode: 404, type }] })],
  ['the default response', (type) => serving({ defaultResponse: { type } })],
  ['a range response', (type) => serving({ rangeResponses: [{ range: '4XX', type }] })],
  ['a response header', (type) => serving({ responseHeaders: [{ name: 'X-Meta', type, required: false }] })],
  [
    'the item type of a list',
    (type) => serving({ pagination: { strategy: 'cursor', param: 'after', itemType: type } }),
  ],
  [
    'a list envelope field',
    (type) =>
      serving({
        pagination: {
          strategy: 'cursor',
          param: 'after',
          itemType: text,
          envelopeFields: [{ name: 'meta', type, required: true }],
        },
      }),
  ],
  ['a callback payload', (type) => serving({ callbacks: [callback({ requestBody: type })] })],
  [
    'a nested callback payload',
    (type) => serving({ callbacks: [callback({ callbacks: [callback({ name: 'inner', requestBody: type })] })] }),
  ],
  ['a webhook payload', (type) => ({ webhooks: [webhook({ requestBody: type })] })],
  ['a webhook header parameter', (type) => ({ webhooks: [webhook({ headerParams: [param(type)] })] })],
  [
    'a webhook payload of a second media type',
    (type) => ({
      webhooks: [
        webhook({
          requestBody: text,
          requestBodyContentTypes: ['text/plain', 'application/xml'],
          requestBodyContents: [
            { contentType: 'text/plain', type: text },
            { contentType: 'application/xml', type },
          ],
        }),
      ],
    }),
  ],
  [
    'a callback payload of a webhook',
    (type) => ({ webhooks: [webhook({ callbacks: [callback({ requestBody: type })] })] }),
  ],
];

/** The same wrapper on the two sides. */
const WRAPPERS: Array<[string, (type: TypeRef) => TypeRef]> = [
  ['bare', (type) => type],
  ['in an array', (type) => ({ kind: 'array', items: type })],
  ['in a map', (type) => ({ kind: 'map', valueType: type })],
  ['under nullable', (type) => ({ kind: 'nullable', inner: type })],
  ['in a union', (type) => ({ kind: 'union', variants: [type, text] })],
  ['in an array of unions', (type) => ({ kind: 'array', items: { kind: 'union', variants: [text, type] } })],
];

/** A spec that holds `type` at a place, with the models and the enums it declares. */
const holding = (
  place: (type: TypeRef) => Partial<ApiSpec>,
  type: TypeRef,
  models: Model[],
  enums: Enum[],
): ApiSpec => {
  const parts = place(type);
  return spec({ ...parts, models: [...(parts.models ?? []), ...models], enums });
};

describe('#868 detectRenames reads each place that holds a type', () => {
  describe.each(PLACES)('%s', (_label, place) => {
    it.each(WRAPPERS)('pairs a model and an enum that only changed their name, %s', (_wrapper, wrap) => {
      const modelsBefore = holding(place, wrap(model('Owner')), [shaped('Owner')], []);
      const modelsAfter = holding(place, wrap(model('Keeper')), [shaped('Keeper')], []);
      expect(renamesOf(modelsBefore, modelsAfter)).toEqual({ models: { Owner: 'Keeper' }, enums: {} });
      expect(renamesOf(modelsAfter, modelsBefore)).toEqual({ models: { Keeper: 'Owner' }, enums: {} });
      const enumsBefore = holding(place, wrap(enumOf('Status')), [], [valued('Status')]);
      const enumsAfter = holding(place, wrap(enumOf('State')), [], [valued('State')]);
      expect(renamesOf(enumsBefore, enumsAfter)).toEqual({ models: {}, enums: { Status: 'State' } });
      expect(renamesOf(enumsAfter, enumsBefore)).toEqual({ models: {}, enums: { State: 'Status' } });
    });

    it('pairs nothing when the wrapper changed, or when the model also changed', () => {
      const before = holding(place, model('Owner'), [shaped('Owner')], []);
      const wrapped = holding(place, { kind: 'array', items: model('Keeper') }, [shaped('Keeper')], []);
      expect(renamesOf(before, wrapped)).toEqual({ models: {}, enums: {} });
      const changed: Model = { name: 'Keeper', fields: [{ name: 'name', type: text, required: false }] };
      expect(renamesOf(before, holding(place, model('Keeper'), [changed], []))).toEqual({ models: {}, enums: {} });
    });
  });

  it('reads the bases of a model, the base that a field comes from, and a discriminator mapping', () => {
    const based = (base: string): Model => ({
      name: 'Pet',
      fields: [{ name: 'name', type: text, required: true, inheritedFrom: model(base) }],
      bases: [model(base)],
    });
    expect(
      renamesOf(
        spec({ models: [based('Animal'), shaped('Animal')] }),
        spec({ models: [based('Creature'), shaped('Creature')] }),
      ),
    ).toEqual({ models: { Animal: 'Creature' }, enums: {} });
    // A dispatcher has no variants: only its mapping names the model.
    const dispatcher = (dog: string): Model => ({
      name: 'Pet',
      fields: [],
      discriminator: { property: 'kind', mapping: { cat: 'Cat', dog } },
    });
    expect(
      renamesOf(
        spec({ models: [dispatcher('Dog'), shaped('Cat'), shaped('Dog')] }),
        spec({ models: [dispatcher('Hound'), shaped('Cat'), shaped('Hound')] }),
      ),
    ).toEqual({ models: { Dog: 'Hound' }, enums: {} });
    // The mapping of an inline union.
    const union = (dog: string): TypeRef => ({
      kind: 'union',
      variants: [model('Cat'), model(dog)],
      discriminator: { property: 'kind', mapping: { cat: 'Cat', dog } },
    });
    expect(
      renamesOf(
        spec({ ...serving({ response: union('Dog') }), models: [shaped('Cat'), shaped('Dog')] }),
        spec({ ...serving({ response: union('Hound') }), models: [shaped('Cat'), shaped('Hound')] }),
      ),
    ).toEqual({ models: { Dog: 'Hound' }, enums: {} });
  });

  it('does not read a place of an operation, a webhook or a model that only one document has', () => {
    const before = spec({ ...serving({ name: 'getOwner', response: model('Owner') }), models: [shaped('Owner')] });
    const after = spec({ ...serving({ name: 'getKeeper', response: model('Keeper') }), models: [shaped('Keeper')] });
    expect(renamesOf(before, after)).toEqual({ models: {}, enums: {} });
    const holder = (name: string, type: string): Model => ({
      name,
      fields: [{ name: 'owner', type: model(type), required: true }],
    });
    expect(
      renamesOf(
        spec({ models: [holder('Pet', 'Owner'), shaped('Owner')] }),
        spec({ models: [holder('Animal', 'Keeper'), shaped('Keeper')] }),
      ),
    ).toEqual({ models: {}, enums: {} });
  });

  it('reads no document when no pair of names can be a rename', () => {
    // A getter that throws shows that the walk does not start.
    const trapped = (models: Model[], enums: Enum[] = []): ApiSpec => {
      const trap = spec({ models, enums });
      Object.defineProperty(trap, 'services', {
        get: () => {
          throw new Error('the walk read the services');
        },
      });
      return trap;
    };
    const found = (before: ApiSpec, after: ApiSpec) =>
      detectRenames(before, after, { old: documentTypes(before), new: documentTypes(after) });
    const none = { models: new Map(), enums: new Map() };
    const one = trapped([shaped('Owner')]);
    // The same names.
    expect(found(one, one)).toEqual(none);
    // A model that is only added, or only removed.
    const two = trapped([shaped('Owner'), shaped('Keeper')]);
    expect(found(one, two)).toEqual(none);
    expect(found(two, one)).toEqual(none);
    // A model that is gone and a new model that is not one shape with it:
    // other field names, or the same field names and another type.
    const titled: Model = { name: 'Keeper', fields: [{ name: 'title', type: text, required: true }] };
    const counted: Model = {
      name: 'Keeper',
      fields: [{ name: 'name', type: { kind: 'primitive', type: 'integer' }, required: true }],
    };
    expect(found(one, trapped([titled]))).toEqual(none);
    expect(found(one, trapped([counted]))).toEqual(none);
    // The same for an enum with other values.
    const state: Enum = { name: 'State', values: [{ name: 'gone', value: 'gone' }] };
    expect(found(trapped([], [valued('Status')]), trapped([], [state]))).toEqual(none);
    // With a pair that can be a rename, the walk reads the documents.
    expect(() => found(one, trapped([shaped('Keeper')]))).toThrow('the walk read the services');
  });
});

describe('#868 the result does not depend on the order of a document', () => {
  /** A seeded generator, so each run uses the same orders. */
  const seeded = (seed: number): (() => number) => {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  };
  /** `value` with the keys of each object in another order. The order of a list stays. */
  const shuffled = <T>(value: T, random: () => number): T => {
    if (Array.isArray(value)) return value.map((entry) => shuffled(entry, random)) as T;
    if (value === null || typeof value !== 'object') return value;
    const entries = Object.entries(value);
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [entries[i], entries[j]] = [entries[j], entries[i]];
    }
    return Object.fromEntries(entries.map(([key, entry]) => [key, shuffled(entry, random)])) as T;
  };

  it('gives the same renames for each order of the models, the fields, the operations and the media types', async () => {
    const person = object({ name: string });
    const address = object({ city: string });
    const content = (owner: string, version: number) => ({
      'application/json': { schema: ref('Pet') },
      'application/xml': { schema: ref(owner) },
      'application/yaml': { schema: object({ a: string }) },
      [`application/yaml; version=${version}`]: { schema: object({ b: string }) },
    });
    const build = (names: { owner: string; vet: string; address: string; status: string }, version: number) =>
      document(
        {
          Pet: pet({ owner: ref(names.owner), vet: ref(names.vet), status: ref(names.status) }),
          [names.owner]: object({ name: string, address: ref(names.address) }),
          [names.vet]: person,
          [names.address]: address,
          [names.status]: { type: 'string', enum: ['active', 'gone'] },
          Tag: object({ label: string }),
        },
        {
          '/pets/{petId}': {
            get: {
              operationId: 'getPet',
              parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
              responses: {
                '200': { description: 'OK', content: content(names.owner, version) },
                '404': { description: 'Not Found', ...json(ref(names.vet)) },
              },
            },
          },
          '/pets': {
            post: {
              operationId: 'createPet',
              requestBody: { required: true, ...json(ref(names.owner)) },
              responses: { '204': { description: 'No Content' } },
            },
          },
          '/tags': { get: { operationId: 'getTag', responses: { '200': { description: 'OK', ...json(ref('Tag')) } } } },
        },
      );
    const before = build({ owner: 'Owner', vet: 'Vet', address: 'Address', status: 'Status' }, 1);
    const after = build({ owner: 'PetOwner', vet: 'PetVet', address: 'Location', status: 'PetStatus' }, 3);
    const renamesIn = async (a: unknown, b: unknown): Promise<string[]> =>
      lines(await diffDocuments(a, b))
        .filter((line) => line.includes('-renamed'))
        .sort();
    const expected = [
      'enum-renamed Status → PetStatus (breaking)',
      'model-renamed Address → Location (breaking)',
      'model-renamed GetPetApplicationYamlVersion1Response → GetPetApplicationYamlVersion3Response (breaking)',
      'model-renamed Owner → PetOwner (breaking)',
      'model-renamed Vet → PetVet (breaking)',
    ];
    expect(await renamesIn(before, after)).toEqual(expected);
    const random = seeded(868);
    for (let i = 0; i < 12; i++) {
      expect(await renamesIn(shuffled(before, random), shuffled(after, random)), `shuffle ${i}`).toEqual(expected);
    }
  });
});

describe('#868 approvals, the summary and the exit code', () => {
  const component = document({ Pet: pet({ owner: ref('Owner') }), Owner: owner });
  const renamed = document({ Pet: pet({ owner: ref('PetOwner') }), PetOwner: owner });
  // A base is no field type: the rename is the only change of this diff.
  const based = (base: string) =>
    document({ Pet: { allOf: [ref(base), object({ id: string })] }, [base]: object({ name: string }) });
  const reason = 'The model has a new name.';

  it('approves a rename with one entry that has the two names', async () => {
    const allow = [{ kind: 'model-renamed' as const, oldName: 'Owner', newName: 'PetOwner', reason }];
    const { exit, report } = await run(component, renamed, { allow });
    expect(exit).toBe(1);
    expect(report.summary).toMatchObject({ renamed: 1, breaking: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
    expect(report.approvals).toEqual({ unmatched: [], invalid: [], inactive: [] });
    expect(report.changes[0]).toEqual({
      kind: 'model-renamed',
      oldName: 'Owner',
      newName: 'PetOwner',
      classification: 'breaking',
      approval: {
        approved: true,
        entry: { kind: 'model-renamed', oldName: 'Owner', newName: 'PetOwner' },
        parts: [{ part: {}, approved: true, approvedBy: [{ index: 0, reason }] }],
      },
    });
  });

  it('does not approve a rename with an entry for another new name, or with the two names exchanged', async () => {
    for (const [oldName, newName] of [
      ['Owner', 'Keeper'],
      ['PetOwner', 'Owner'],
    ]) {
      const { exit, report } = await run(component, renamed, {
        allow: [{ kind: 'model-renamed', oldName, newName, reason }],
      });
      expect(exit).toBe(2);
      expect(report.summary).toMatchObject({ approvedBreaking: 0, unapprovedBreaking: 1 });
      expect(report.approvals.unmatched).toEqual([
        { index: 0, entry: { kind: 'model-renamed', oldName, newName }, why: 'The report has no such change.' },
      ]);
    }
  });

  it('does not match a model-removed entry that was written for the rename, and says what to write', async () => {
    const allow = [{ kind: 'model-removed' as const, name: 'Owner', reason }];
    const { exit, report } = await run(component, renamed, { allow });
    expect(exit).toBe(2);
    expect(report.summary).toMatchObject({ approvedBreaking: 0, unapprovedBreaking: 1 });
    expect(report.approvals.unmatched).toEqual([
      {
        index: 0,
        entry: { kind: 'model-removed', name: 'Owner' },
        why: 'The report has no such change. The report has a `model-renamed` change for this name. Write {"kind":"model-renamed","oldName":"Owner","newName":"PetOwner"} in the place of this entry.',
      },
    ]);
    const reviewed = diffSpecs(await parseSpec(await writeSpec(component)), await parseSpec(await writeSpec(renamed)), {
      allow,
    });
    expect(diffApprovalsFail(reviewed)).toBe(true);
    expect(explainDiffApprovals(reviewed)).toEqual([
      '1 breaking change is not approved:',
      '  model-renamed oldName="Owner" newName="PetOwner"',
      '    not approved: {}',
      'diff.allow has entries that approve nothing:',
      '  diff.allow[0] (model-removed name="Owner"): The report has no such change. The report has a `model-renamed` change for this name. Write {"kind":"model-renamed","oldName":"Owner","newName":"PetOwner"} in the place of this entry.',
    ]);
    // An entry for a model that the report does not rename has the text that it had.
    const other = await run(component, renamed, { allow: [{ kind: 'model-removed', name: 'Pet', reason }] });
    expect(other.report.approvals.unmatched[0].why).toBe('The report has no such change.');
  });

  it('does the same for an enum', async () => {
    const status: Schema = { type: 'string', enum: ['active', 'gone'] };
    const before = document({ Pet: pet({ status: ref('Status') }), Status: status });
    const after = document({ Pet: pet({ status: ref('PetStatus') }), PetStatus: status });
    const approved = await run(before, after, {
      allow: [{ kind: 'enum-renamed', oldName: 'Status', newName: 'PetStatus', reason }],
    });
    expect(approved.exit).toBe(1);
    expect(approved.report.summary).toMatchObject({ renamed: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
    const stale = await run(before, after, { allow: [{ kind: 'enum-removed', name: 'Status', reason }] });
    expect(stale.exit).toBe(2);
    expect(stale.report.approvals.unmatched[0].why).toBe(
      'The report has no such change. The report has a `enum-renamed` change for this name. Write {"kind":"enum-renamed","oldName":"Status","newName":"PetStatus"} in the place of this entry.',
    );
  });

  it('exits 2 for a diff whose only change is a rename, and 1 when an entry approves it', async () => {
    const open = await run(based('Animal'), based('Creature'));
    expect(open.exit).toBe(2);
    expect(open.report.changes).toEqual([
      { kind: 'model-renamed', oldName: 'Animal', newName: 'Creature', classification: 'breaking', approval: null },
    ]);
    expect(open.report.summary).toEqual({
      added: 0,
      removed: 0,
      renamed: 1,
      modified: 0,
      breaking: 1,
      additive: 0,
      behaviorChanges: 0,
      approvedBreaking: 0,
      unapprovedBreaking: 1,
    });
    const approved = await run(based('Animal'), based('Creature'), {
      allow: [{ kind: 'model-renamed', oldName: 'Animal', newName: 'Creature', reason }],
    });
    expect(approved.exit).toBe(1);
    expect(approved.report.summary).toMatchObject({ renamed: 1, approvedBreaking: 1, unapprovedBreaking: 0 });
    expect((await run(based('Animal'), based('Animal'))).exit).toBe(0);
  });

  it('prints zero renames in CLI JSON and omits the empty count in the library', async () => {
    const withEmail = document({
      Pet: pet({ owner: ref('Owner') }),
      Owner: object({ name: string, email: string }, ['name']),
    });
    const { report } = await run(component, withEmail);
    expect(report.summary).toEqual({
      added: 0,
      removed: 0,
      modified: 1,
      breaking: 0,
      additive: 1,
      behaviorChanges: 0,
      renamed: 0,
      approvedBreaking: 0,
      unapprovedBreaking: 0,
    });
    const library = await diffDocuments(component, withEmail);
    expect(Object.keys(library.summary)).not.toContain('renamed');
  });

  it('puts each change in one count of the summary', async () => {
    const before = document({
      Pet: pet({ owner: ref('Owner') }),
      Owner: owner,
      Spare: owner,
      Tag: object({ label: string }),
    });
    const after = document({
      Pet: pet({ owner: ref('PetOwner') }),
      PetOwner: owner,
      Unused: owner,
      Tag: object({ label: string, color: string }, ['label']),
    });
    const { changes, summary } = await diffDocuments(before, after);
    expect(summary).toEqual({
      added: 1,
      removed: 1,
      renamed: 1,
      modified: 2,
      breaking: 2,
      additive: 3,
      behaviorChanges: 0,
    });
    expect(summary.added + summary.removed + (summary.renamed ?? 0) + summary.modified).toBe(changes.length);
  });
});

describe('#868 diffModels', () => {
  const holder = (type: string): Model => ({
    name: 'Pet',
    fields: [{ name: 'owner', type: model(type), required: true }],
  });
  const oldModels = [holder('Owner'), shaped('Owner')];
  const newModels = [holder('Keeper'), shaped('Keeper')];

  it('reports the pair without the renames, as before', () => {
    const kinds = (changes: Array<{ kind: string }>): string[] => changes.map((change) => change.kind);
    expect(kinds(diffModels(oldModels, newModels))).toEqual(['model-added', 'model-removed', 'model-modified']);
    const shapes = {
      old: documentTypes({ models: oldModels, enums: [] }),
      new: documentTypes({ models: newModels, enums: [] }),
    };
    expect(kinds(diffModels(oldModels, newModels, undefined, shapes))).toEqual([
      'model-added',
      'model-removed',
      'model-modified',
    ]);
  });

  it('reports one model-renamed in the place of the model-removed, with the renames', () => {
    const others = [shaped('Gone'), ...oldModels];
    const more = [shaped('New'), ...newModels];
    expect(
      diffModels(others, more, undefined, undefined, new Map([['Owner', 'Keeper']])).filter(
        (change) => change.kind !== 'model-modified',
      ),
    ).toEqual([
      { kind: 'model-added', name: 'New', classification: 'additive' },
      { kind: 'model-removed', name: 'Gone', classification: 'breaking' },
      { kind: 'model-renamed', oldName: 'Owner', newName: 'Keeper', classification: 'breaking' },
    ]);
  });
});

/**
 * `detectRenames` compares two names with `oneShape` only when they have
 * the same field names, or the same value names (`candidateNames`). That
 * shortcut is correct while two names that are one shape have the same
 * member names.
 *
 * Each row is one edit of a model or of an enum under a new name, in one
 * place. The result of `detectRenames` must be the answer of `oneShape`,
 * in the two directions. Thus a test fails when `oneShape` accepts a pair
 * that the shortcut does not compare: for example, if `oneShape` starts to
 * accept a model that got an optional field. Each row also pins the answer
 * of `oneShape`, so the rows are known to have the two classes.
 */
describe('#868 a rename is exactly a pair that oneShape accepts, with the shortcut on the member names', () => {
  const integer: TypeRef = { kind: 'primitive', type: 'integer' };
  const base: Model = {
    name: 'Base',
    fields: [
      { name: 'id', type: text, required: true },
      { name: 'tag', type: text, required: false },
    ],
  };
  const withFields = (fields: Model['fields']): Model => ({ ...base, fields });
  const [id, tag] = base.fields;
  /** [the edit, the edited model, whether the two are one shape]. */
  const MODELS: Array<[string, Model, boolean]> = [
    ['no edit', base, true],
    ['a description on the model', { ...base, description: 'A pet.' }, true],
    ['a description on a field', withFields([{ ...id, description: 'The id.' }, tag]), true],
    ['the fields in another order', withFields([tag, id]), true],
    // `oneShape` reads the fields by name, so the second `tag` is the same field.
    ['a field written two times', withFields([id, tag, { ...tag }]), true],
    // The member names differ.
    ['an optional field added', withFields([id, tag, { name: 'note', type: text, required: false }]), false],
    ['a required field added', withFields([id, tag, { name: 'note', type: text, required: true }]), false],
    ['a field removed', withFields([id]), false],
    ['each field removed', withFields([]), false],
    ['a field with another name', withFields([id, { ...tag, name: 'label' }]), false],
    ['a field with the name of the other field', withFields([id, { ...tag, name: 'id' }]), false],
    // The member names are the same.
    ['a field with another type', withFields([id, { ...tag, type: integer }]), false],
    ['a field made required', withFields([id, { ...tag, required: true }]), false],
    ['a field made deprecated', withFields([id, { ...tag, deprecated: true }]), false],
    ['a limit on a field', withFields([id, { ...tag, constraints: { maxLength: 5 } }]), false],
    ['a field made read-only', withFields([id, { ...tag, readOnly: true }]), false],
    ['the model made deprecated', { ...base, deprecated: true }, false],
    ['a limit on the model', { ...base, constraints: { maxProperties: 3 } }, false],
    ['variants on the model', { ...base, variants: [text, integer] }, false],
  ];
  const values = (...names: string[]): Enum['values'] => names.map((name) => ({ name, value: name }));
  const status: Enum = { name: 'Base', values: values('active', 'gone') };
  const ENUMS: Array<[string, Enum, boolean]> = [
    ['no edit', status, true],
    ['a description on the enum', { ...status, description: 'The state.' }, true],
    [
      'a description on a value',
      { ...status, values: [{ ...status.values[0], description: 'In use.' }, status.values[1]] },
      true,
    ],
    ['the values in another order', { ...status, values: values('gone', 'active') }, true],
    // The member names differ.
    ['a value added', { ...status, values: values('active', 'gone', 'lost') }, false],
    ['a value removed', { ...status, values: values('active') }, false],
    ['each value removed', { ...status, values: [] }, false],
    ['a value with another name', { ...status, values: [status.values[0], { name: 'left', value: 'gone' }] }, false],
    // The member names are the same.
    ['a value with another value', { ...status, values: [status.values[0], { name: 'gone', value: 'left' }] }, false],
    [
      'a value made deprecated',
      { ...status, values: [status.values[0], { ...status.values[1], deprecated: true }] },
      false,
    ],
    ['a default', { ...status, default: 'active' }, false],
    ['the enum made deprecated', { ...status, deprecated: true }, false],
  ];
  const holder = (type: TypeRef): Model => ({ name: 'Pet', fields: [{ name: 'thing', type, required: true }] });
  const shapesOf = (before: ApiSpec, after: ApiSpec) => ({ old: documentTypes(before), new: documentTypes(after) });

  it.each(MODELS)('a model with %s', (_label, edited, one) => {
    const versions = [
      spec({ models: [holder(model('Old')), { ...base, name: 'Old' }] }),
      spec({ models: [holder(model('New')), { ...edited, name: 'New' }] }),
    ];
    for (const [before, after, oldName, newName] of [
      [versions[0], versions[1], 'Old', 'New'],
      [versions[1], versions[0], 'New', 'Old'],
    ] as const) {
      // The rename is the answer of `oneShape`, whatever that answer is.
      const accepted = oneShape(model(oldName), model(newName), shapesOf(before, after));
      expect(renamesOf(before, after), `${oldName} → ${newName}`).toEqual({
        models: accepted ? { [oldName]: newName } : {},
        enums: {},
      });
      expect(accepted, `${oldName} → ${newName}`).toBe(one);
    }
  });

  it.each(ENUMS)('an enum with %s', (_label, edited, one) => {
    const versions = [
      spec({ models: [holder(enumOf('Old'))], enums: [{ ...status, name: 'Old' }] }),
      spec({ models: [holder(enumOf('New'))], enums: [{ ...edited, name: 'New' }] }),
    ];
    for (const [before, after, oldName, newName] of [
      [versions[0], versions[1], 'Old', 'New'],
      [versions[1], versions[0], 'New', 'Old'],
    ] as const) {
      const accepted = oneShape(enumOf(oldName), enumOf(newName), shapesOf(before, after));
      expect(renamesOf(before, after), `${oldName} → ${newName}`).toEqual({
        models: {},
        enums: accepted ? { [oldName]: newName } : {},
      });
      expect(accepted, `${oldName} → ${newName}`).toBe(one);
    }
  });
});
