/**
 * The text of a document — a `summary`, a `description` — is no contract,
 * and an emitter writes it into the SDK as comments. So a change to it
 * changes the generated code, and `oagen diff` says so: additive always,
 * as a `summaryChanged` or a `descriptionChanged` flag on the owning
 * `-modified` change with the two sides beside it, as a
 * `…-description-changed` entry for a parameter, a response header, a
 * field or an enum value, and as a `service-modified` change for a
 * service. A change whose only content is text is still reported. Nothing
 * is mirrored into `behaviorChanges`: the text changes no behavior.
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffCommand } from '../../src/cli/diff.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { descriptionShift, summaryShift } from '../../src/differ/classify.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';
import { parseSpec } from '../../src/parser/parse.js';
import type { ApiSpec, Callback, Enum, Model, Operation, Service, Webhook } from '../../src/ir/types.js';
import { contractChanges, withoutText } from './without-text.js';

const string = { kind: 'primitive', type: 'string' } as const;

const pet = (over: Partial<Model> = {}, nameText?: string): Model => ({
  name: 'Pet',
  fields: [
    { name: 'name', type: string, required: true, ...(nameText !== undefined ? { description: nameText } : {}) },
    { name: 'status', type: { kind: 'enum', name: 'PetStatus' }, required: false },
  ],
  ...over,
});

const petStatus = (soldText?: string): Enum => ({
  name: 'PetStatus',
  values: [
    { name: 'AVAILABLE', value: 'available' },
    { name: 'SOLD', value: 'sold', ...(soldText !== undefined ? { description: soldText } : {}) },
  ],
});

const getPet = (over: Partial<Operation> = {}): Operation => ({
  name: 'getPet',
  httpMethod: 'get',
  path: '/pets/{id}',
  pathParams: [{ name: 'id', type: string, required: true }],
  queryParams: [{ name: 'expand', type: string, required: false }],
  headerParams: [],
  response: { kind: 'model', name: 'Pet' },
  errors: [],
  injectIdempotencyKey: false,
  ...over,
});

const spec = (
  parts: { model?: Model; enum?: Enum; operation?: Operation; service?: Partial<Service>; webhooks?: Webhook[] } = {},
  version = '1',
): ApiSpec => ({
  name: 'Pets',
  version,
  baseUrl: 'https://api.example.com',
  models: [parts.model ?? pet()],
  enums: [parts.enum ?? petStatus()],
  services: [{ name: 'Pets', operations: [parts.operation ?? getPet()], ...parts.service }],
  ...(parts.webhooks ? { webhooks: parts.webhooks } : {}),
  sdk: defaultSdkBehavior(),
});

const TEXT_ONLY = { added: 0, removed: 0, modified: 1, breaking: 0, additive: 1, behaviorChanges: 0 };

describe('the two helpers every site reads', () => {
  it('give both sides when the text differs, and nothing when it does not', () => {
    expect(descriptionShift({ description: 'A pet.' }, { description: 'One pet.' })).toEqual({
      oldDescription: 'A pet.',
      newDescription: 'One pet.',
    });
    expect(descriptionShift({ description: 'A pet.' }, { description: 'A pet.' })).toBeUndefined();
    expect(summaryShift({ summary: 'Get a pet' }, { summary: 'Fetch a pet' })).toEqual({
      oldSummary: 'Get a pet',
      newSummary: 'Fetch a pet',
    });
    expect(summaryShift({ summary: 'Get a pet' }, { summary: 'Get a pet' })).toBeUndefined();
  });

  it('carry only the side that has a text, and read an empty string as none', () => {
    expect(descriptionShift({}, { description: 'A pet.' })).toEqual({ newDescription: 'A pet.' });
    expect(descriptionShift({ description: 'A pet.' }, {})).toEqual({ oldDescription: 'A pet.' });
    expect(descriptionShift({}, {})).toBeUndefined();
    expect(descriptionShift({ description: '' }, {})).toBeUndefined();
    expect(descriptionShift({}, { description: '' })).toBeUndefined();
    expect(summaryShift({ summary: '' }, { summary: 'Get a pet' })).toEqual({ newSummary: 'Get a pet' });
  });

  it('compare the text character for character: case and spacing are text', () => {
    expect(descriptionShift({ description: 'A pet.' }, { description: 'a pet.' })).toBeDefined();
    expect(descriptionShift({ description: 'A pet.' }, { description: 'A pet. ' })).toBeDefined();
  });
});

describe('an operation', () => {
  it('reports its summary changing as additive, alone, with both sides, and mirrors nothing', () => {
    const report = diffSpecs(
      spec({ operation: getPet({ summary: 'Re-encrypt a data key' }) }),
      spec({ operation: getPet({ summary: 'Rekey a data key' }) }, '2'),
    );
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).toMatchObject({
      kind: 'operation-modified',
      serviceName: 'Pets',
      operationName: 'getPet',
      summaryChanged: true,
      oldSummary: 'Re-encrypt a data key',
      newSummary: 'Rekey a data key',
      paramChanges: [],
      responseChanged: false,
      classification: 'additive',
    });
    expect(report.changes[0]).not.toHaveProperty('descriptionChanged');
    expect(report.behaviorChanges).toEqual([]);
    expect(report.summary).toEqual(TEXT_ONLY);
  });

  it('reports its description changing the same way, beside the summary when both moved', () => {
    const alone = diffSpecs(
      spec({ operation: getPet({ description: 'Get a pet.' }) }),
      spec({ operation: getPet({ description: 'Get one pet by id.' }) }),
    );
    expect(alone.changes[0]).toMatchObject({
      kind: 'operation-modified',
      descriptionChanged: true,
      oldDescription: 'Get a pet.',
      newDescription: 'Get one pet by id.',
      classification: 'additive',
    });
    expect(alone.changes[0]).not.toHaveProperty('summaryChanged');

    const both = diffSpecs(
      spec({ operation: getPet({ summary: 'Get', description: 'Get a pet.' }) }),
      spec({ operation: getPet({ summary: 'Fetch', description: 'Fetch a pet.' }) }),
    );
    expect(both.changes).toHaveLength(1);
    expect(both.changes[0]).toMatchObject({
      summaryChanged: true,
      oldSummary: 'Get',
      newSummary: 'Fetch',
      descriptionChanged: true,
      oldDescription: 'Get a pet.',
      newDescription: 'Fetch a pet.',
    });
    expect(both.summary).toEqual(TEXT_ONLY);
  });

  it('carries only the side that has a text: appearing and disappearing', () => {
    const appeared = diffSpecs(spec(), spec({ operation: getPet({ description: 'Get a pet.' }) })).changes[0];
    expect(appeared).toMatchObject({ descriptionChanged: true, newDescription: 'Get a pet.' });
    expect(appeared).not.toHaveProperty('oldDescription');
    const gone = diffSpecs(spec({ operation: getPet({ summary: 'Get' }) }), spec()).changes[0];
    expect(gone).toMatchObject({ summaryChanged: true, oldSummary: 'Get' });
    expect(gone).not.toHaveProperty('newSummary');
  });

  it('reports a parameter’s description as a param-description-changed entry, with its location', () => {
    const described = (text: string) =>
      getPet({ queryParams: [{ name: 'expand', type: string, required: false, description: text }] });
    const report = diffSpecs(
      spec({ operation: described('What to expand.') }),
      spec({ operation: described('The relations to expand.') }),
    );
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).toMatchObject({
      kind: 'operation-modified',
      paramChanges: [
        {
          kind: 'param-description-changed',
          paramName: 'expand',
          paramLocation: 'query',
          classification: 'additive',
          oldDescription: 'What to expand.',
          newDescription: 'The relations to expand.',
        },
      ],
      classification: 'additive',
    });
    expect(report.changes[0]).not.toHaveProperty('descriptionChanged');
    expect(report.behaviorChanges).toEqual([]);
    expect(report.summary).toEqual(TEXT_ONLY);
  });

  it('reports a response header’s description as a header-description-changed entry', () => {
    const limited = (text?: string) =>
      getPet({
        responseStatusCode: 200,
        responseHeaders: [
          { name: 'X-Rate-Limit', type: string, required: false, ...(text !== undefined ? { description: text } : {}) },
        ],
      });
    const report = diffSpecs(spec({ operation: limited() }), spec({ operation: limited('Requests left.') }));
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).toMatchObject({
      kind: 'operation-modified',
      responseHeadersChanged: true,
      responseHeaderChanges: [
        {
          kind: 'header-description-changed',
          headerName: 'X-Rate-Limit',
          statusCode: 200,
          classification: 'additive',
          newDescription: 'Requests left.',
        },
      ],
      classification: 'additive',
    });
    expect(report.summary).toEqual(TEXT_ONLY);
  });

  it('reports a list envelope field’s description, which no model carries', () => {
    const listed = (text: string) =>
      getPet({
        name: 'listPets',
        path: '/pets',
        pathParams: [],
        pagination: {
          strategy: 'cursor',
          param: 'after',
          dataPath: 'data',
          itemType: { kind: 'model', name: 'Pet' },
          envelopeFields: [
            { name: 'has_more', type: { kind: 'primitive', type: 'boolean' }, required: true, description: text },
          ],
        },
      });
    const report = diffSpecs(
      spec({ operation: listed('More pages.') }),
      spec({ operation: listed('More pets follow.') }),
    );
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).toMatchObject({
      kind: 'operation-modified',
      operationName: 'listPets',
      envelopeFieldChanges: [
        {
          kind: 'field-description-changed',
          fieldName: 'has_more',
          classification: 'additive',
          oldDescription: 'More pages.',
          newDescription: 'More pets follow.',
        },
      ],
      classification: 'additive',
    });
  });

  it('does not compare the text of a response or of a request body', () => {
    const before = getPet({
      responseDescription: 'A pet.',
      requestBodyDescription: 'Nothing.',
      errors: [{ statusCode: 404, description: 'Not found.' }],
    });
    const after = getPet({
      responseDescription: 'The pet.',
      requestBodyDescription: 'Still nothing.',
      errors: [{ statusCode: 404, description: 'No pet has that id.' }],
    });
    expect(diffSpecs(spec({ operation: before }), spec({ operation: after })).changes).toEqual([]);
  });

  it('keeps a breaking change breaking, with the text beside it as additive entries', () => {
    const report = diffSpecs(
      spec({ operation: getPet({ summary: 'Get' }) }),
      spec({
        operation: getPet({
          summary: 'Fetch',
          path: '/animals/{id}',
          queryParams: [{ name: 'expand', type: string, required: false, description: 'What to expand.' }],
        }),
      }),
    );
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).toMatchObject({
      pathChanged: true,
      summaryChanged: true,
      paramChanges: [{ kind: 'param-description-changed', classification: 'additive' }],
      classification: 'breaking',
    });
    expect(report.summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
  });
});

describe('a model and its fields', () => {
  it('reports the model’s own description as additive, alone, with both sides', () => {
    const report = diffSpecs(
      spec({ model: pet({ description: 'A pet.' }) }),
      spec({ model: pet({ description: 'A pet in the store.' }) }),
    );
    expect(report.changes).toEqual([
      {
        kind: 'model-modified',
        name: 'Pet',
        fieldChanges: [],
        deprecatedChanged: false,
        descriptionChanged: true,
        oldDescription: 'A pet.',
        newDescription: 'A pet in the store.',
        classification: 'additive',
      },
    ]);
    expect(report.behaviorChanges).toEqual([]);
    expect(report.summary).toEqual(TEXT_ONLY);
  });

  it('reports a field’s description as a field-description-changed entry, never a type change', () => {
    const report = diffSpecs(
      spec({ model: pet({}, 'A list of human-readable error messages.') }),
      spec({ model: pet({}, 'A list of validation error messages.') }),
    );
    expect(report.changes).toEqual([
      {
        kind: 'model-modified',
        name: 'Pet',
        fieldChanges: [
          {
            kind: 'field-description-changed',
            fieldName: 'name',
            classification: 'additive',
            oldDescription: 'A list of human-readable error messages.',
            newDescription: 'A list of validation error messages.',
          },
        ],
        deprecatedChanged: false,
        classification: 'additive',
      },
    ]);
    expect(report.summary).toEqual(TEXT_ONLY);
  });

  it('reports the text beside a field that also changed its type, which stays breaking', () => {
    const retyped: Model = {
      ...pet(),
      fields: [
        { name: 'name', type: { kind: 'primitive', type: 'integer' }, required: true, description: 'A number now.' },
        { name: 'status', type: { kind: 'enum', name: 'PetStatus' }, required: false },
      ],
    };
    const report = diffSpecs(spec(), spec({ model: retyped }));
    expect(report.changes).toEqual([
      {
        kind: 'model-modified',
        name: 'Pet',
        fieldChanges: [
          { kind: 'field-type-changed', fieldName: 'name', classification: 'breaking', details: 'type changed' },
          {
            kind: 'field-description-changed',
            fieldName: 'name',
            classification: 'additive',
            newDescription: 'A number now.',
          },
        ],
        deprecatedChanged: false,
        classification: 'breaking',
      },
    ]);
  });
});

describe('an enum value', () => {
  it('reports its description as a value-description-changed entry, with the values unchanged', () => {
    const report = diffSpecs(spec({ enum: petStatus('Sold.') }), spec({ enum: petStatus('No longer for sale.') }));
    expect(report.changes).toEqual([
      {
        kind: 'enum-modified',
        name: 'PetStatus',
        valueChanges: [
          {
            kind: 'value-description-changed',
            valueName: 'SOLD',
            classification: 'additive',
            oldDescription: 'Sold.',
            newDescription: 'No longer for sale.',
          },
        ],
        deprecatedChanged: false,
        classification: 'additive',
      },
    ]);
    expect(report.behaviorChanges).toEqual([]);
    expect(report.summary).toEqual(TEXT_ONLY);
  });
});

describe('a service', () => {
  it('reports its description as one additive service-modified change, before its operations', () => {
    const report = diffSpecs(
      spec({ service: { description: 'Manage pets.' }, operation: getPet({ summary: 'Get' }) }),
      spec({ service: { description: 'Manage the pets of the store.' }, operation: getPet({ summary: 'Fetch' }) }),
    );
    expect(report.changes).toHaveLength(2);
    expect(report.changes[0]).toEqual({
      kind: 'service-modified',
      name: 'Pets',
      descriptionChanged: true,
      oldDescription: 'Manage pets.',
      newDescription: 'Manage the pets of the store.',
      classification: 'additive',
    });
    expect(report.changes[1]).toMatchObject({ kind: 'operation-modified', summaryChanged: true });
    expect(report.behaviorChanges).toEqual([]);
    expect(report.summary).toEqual({ added: 0, removed: 0, modified: 2, breaking: 0, additive: 2, behaviorChanges: 0 });
  });

  it('reports no service-modified change for a service whose operations alone changed', () => {
    const report = diffSpecs(
      spec({ service: { description: 'Manage pets.' } }),
      spec({ service: { description: 'Manage pets.' }, operation: getPet({ path: '/animals/{id}' }) }),
    );
    expect(report.changes.map((change) => change.kind)).toEqual(['operation-modified']);
  });
});

describe('a webhook and a callback', () => {
  const petAdopted = (over: Partial<Webhook> = {}, signatureText?: string): Webhook => ({
    name: 'petAdopted',
    httpMethod: 'post',
    headerParams: [
      {
        name: 'X-Signature',
        type: string,
        required: true,
        ...(signatureText !== undefined ? { description: signatureText } : {}),
      },
    ],
    queryParams: [],
    requestBody: { kind: 'model', name: 'Pet' },
    responses: [{ statusCode: 200 }],
    ...over,
  });

  it('reports a webhook’s summary, description and parameter text as additive', () => {
    const report = diffSpecs(
      spec({ webhooks: [petAdopted({ summary: 'Adopted', description: 'A pet was adopted.' }, 'The signature.')] }),
      spec({ webhooks: [petAdopted({ summary: 'Pet adopted', description: 'A pet has a home.' }, 'The HMAC.')] }),
    );
    expect(report.changes).toEqual([
      {
        kind: 'webhook-modified',
        name: 'petAdopted',
        httpMethod: 'post',
        paramChanges: [
          {
            kind: 'param-description-changed',
            paramName: 'X-Signature',
            classification: 'additive',
            paramLocation: 'header',
            oldDescription: 'The signature.',
            newDescription: 'The HMAC.',
          },
        ],
        requestBodyChanged: false,
        responsesChanged: false,
        deprecatedChanged: false,
        securityChanged: false,
        tagsChanged: false,
        summaryChanged: true,
        oldSummary: 'Adopted',
        newSummary: 'Pet adopted',
        descriptionChanged: true,
        oldDescription: 'A pet was adopted.',
        newDescription: 'A pet has a home.',
        classification: 'additive',
      },
    ]);
    expect(report.behaviorChanges).toEqual([]);
    expect(report.summary).toEqual(TEXT_ONLY);
  });

  it('reports a callback’s description as additive, on the callback-modified change of its operation', () => {
    const callback = (text: string): Callback => ({
      ...petAdopted({ description: text }),
      expression: '{$request.body#/callbackUrl}',
    });
    const report = diffSpecs(
      spec({ operation: getPet({ callbacks: [callback('Called when adopted.')] }) }),
      spec({ operation: getPet({ callbacks: [callback('Called once the pet has a home.')] }) }),
    );
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).toMatchObject({
      kind: 'callback-modified',
      name: 'petAdopted',
      expression: '{$request.body#/callbackUrl}',
      serviceName: 'Pets',
      operationName: 'getPet',
      descriptionChanged: true,
      oldDescription: 'Called when adopted.',
      newDescription: 'Called once the pet has a home.',
      classification: 'additive',
    });
  });
});

describe('a report without a text change', () => {
  it('carries none of the text keys: identical specs report nothing', () => {
    const described = spec({
      model: pet({ description: 'A pet.' }, 'Its name.'),
      enum: petStatus('Sold.'),
      service: { description: 'Manage pets.' },
      operation: getPet({ summary: 'Get', description: 'Get a pet.' }),
    });
    const report = diffSpecs(described, structuredClone(described));
    expect(report.changes).toEqual([]);
    expect(report.summary).toEqual({ added: 0, removed: 0, modified: 0, breaking: 0, additive: 0, behaviorChanges: 0 });
  });

  it('leaves the flags off a change that has another cause', () => {
    const report = diffSpecs(
      spec({ operation: getPet({ summary: 'Get', description: 'Get a pet.' }) }),
      spec({ operation: getPet({ summary: 'Get', description: 'Get a pet.', path: '/animals/{id}' }) }),
    );
    expect(report.changes).toHaveLength(1);
    for (const key of ['summaryChanged', 'oldSummary', 'newSummary', 'descriptionChanged', 'oldDescription']) {
      expect(report.changes[0]).not.toHaveProperty(key);
    }
  });
});

describe('approvals', () => {
  it('ask for nothing: a text change is never breaking, so an empty allow list leaves nothing open', () => {
    const report = diffSpecs(
      spec({ operation: getPet({ summary: 'Get' }) }),
      spec({ operation: getPet({ summary: 'Fetch' }) }),
      { allow: [] },
    );
    expect(report.summary).toMatchObject({ breaking: 0, additive: 1, approvedBreaking: 0, unapprovedBreaking: 0 });
    expect(report.approvals).toEqual({ unmatched: [], invalid: [], inactive: [] });
    expect(report.changes[0]).not.toHaveProperty('approval');
  });

  it('refuse an entry that names a text change, as they refuse each kind that never breaks', () => {
    const before = spec({ operation: getPet({ path: '/pets/{id}' }) });
    const after = spec({
      operation: getPet({
        path: '/animals/{id}',
        queryParams: [{ name: 'expand', type: string, required: false, description: 'What to expand.' }],
      }),
    });
    const report = diffSpecs(before, after, {
      allow: [
        {
          kind: 'operation-modified',
          serviceName: 'Pets',
          operationName: 'getPet',
          reason: 'a text change needs no approval',
          // @ts-expect-error — the type of an approval has no such kind
          paramChanges: [{ kind: 'param-description-changed', paramName: 'expand', paramLocation: 'query' }],
        },
      ],
    });
    expect(report.approvals.invalid).toHaveLength(1);
    expect(report.approvals.invalid[0]!.errors[0]).toContain(
      'a `param-description-changed` entry is never breaking, so there is nothing to approve.',
    );
  });
});

describe('the comparison that puts the text aside (`without-text.ts`)', () => {
  it('takes the text off each node that `oagen diff` compares', () => {
    const described = spec({
      model: pet({ description: 'A pet.' }, 'Its name.'),
      enum: petStatus('Sold.'),
      service: { description: 'Manage pets.' },
      operation: getPet({
        summary: 'Get',
        description: 'Get a pet.',
        queryParams: [{ name: 'expand', type: string, required: false, description: 'What to expand.' }],
        responseHeaders: [{ name: 'X-Rate-Limit', type: string, required: false, description: 'Requests left.' }],
      }),
    });
    expect(withoutText(described)).toEqual(
      spec({
        operation: getPet({ responseHeaders: [{ name: 'X-Rate-Limit', type: string, required: false }] }),
      }),
    );
    // The spec that the caller holds is not changed.
    expect(described.services[0]!.operations[0]!.summary).toBe('Get');
    expect(contractChanges(spec(), described)).toMatchObject([{ responseHeaderChanges: [{ kind: 'header-added' }] }]);
  });

  it('leaves a key that a document wrote, whatever its name: a difference under it is still reported', () => {
    // A property named `description`: the key says which property the rule
    // is about, so a change under it is a change of the contract.
    const limited = (needs: string[]): Model => pet({ constraints: { dependentRequired: { description: needs } } });
    const [before, after] = [spec({ model: limited(['name']) }), spec({ model: limited(['name', 'status']) })];
    expect(withoutText(after).models[0]!.constraints).toEqual({
      dependentRequired: { description: ['name', 'status'] },
    });
    const changes = contractChanges(before, after);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'model-modified', name: 'Pet', constraintsChanged: true });

    // A discriminator value named `summary`, and an extension that holds a `description`.
    const union: Model = pet({
      extensions: { 'x-docs': { description: 'Kept.' } },
      fields: [
        {
          name: 'owner',
          required: true,
          type: {
            kind: 'union',
            variants: [
              { kind: 'model', name: 'Person' },
              { kind: 'model', name: 'Shelter' },
            ],
            discriminator: { property: 'kind', mapping: { summary: 'Person', description: 'Shelter' } },
          },
        },
      ],
    });
    expect(withoutText(spec({ model: union })).models[0]).toEqual(union);
  });
});

describe('two documents that differ in their text alone', () => {
  /** The shape of the Vault change that no report showed: a summary renamed, descriptions rewritten. */
  const document = (text: { tag: string; summary: string; description: string; context: string; key: string }) => ({
    openapi: '3.1.0',
    info: { title: 'Vault', version: '1.0.0' },
    tags: [{ name: 'vault', description: text.tag }],
    paths: {
      '/vault/v1/keys/rekey': {
        post: {
          operationId: 'rekey',
          tags: ['vault'],
          summary: text.summary,
          description: text.description,
          parameters: [{ name: 'context', in: 'query', description: text.context, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/DataKey' } } },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        DataKey: {
          type: 'object',
          required: ['encrypted_keys'],
          properties: { encrypted_keys: { type: 'string', description: text.key } },
        },
      },
    },
  });
  const OLD = document({
    tag: 'Encrypt data.',
    summary: 'Re-encrypt a data key',
    description: 'Decrypt an existing data key and re-encrypt it under a new key context.',
    context: 'The key context.',
    key: 'The encrypted key.',
  });
  const NEW = document({
    tag: 'Encrypt and store data.',
    summary: 'Rekey a data key',
    description: 'Re-encrypt an existing data key under a new key context.',
    context: 'The new key context.',
    key: 'The encrypted data key blob.',
  });

  const dir = fs.mkdtemp(path.join(os.tmpdir(), 'oagen-text-changes-'));
  afterAll(async () => fs.rm(await dir, { recursive: true, force: true }));
  const write = async (name: string, doc: unknown): Promise<string> => {
    const file = path.join(await dir, name);
    await fs.writeFile(file, JSON.stringify(doc));
    return file;
  };

  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());

  it('give one additive change for each node whose text moved, and nothing once the text is put aside', async () => {
    const [before, after] = [
      await parseSpec(await write('old.json', OLD)),
      await parseSpec(await write('new.json', NEW)),
    ];
    const report = diffSpecs(before, after);
    expect(report.changes.map((change) => `${change.classification} ${change.kind}`)).toEqual([
      'additive model-modified',
      'additive service-modified',
      'additive operation-modified',
    ]);
    expect(report.changes[0]).toMatchObject({
      name: 'DataKey',
      fieldChanges: [
        {
          kind: 'field-description-changed',
          fieldName: 'encrypted_keys',
          oldDescription: 'The encrypted key.',
          newDescription: 'The encrypted data key blob.',
        },
      ],
    });
    expect(report.changes[1]).toMatchObject({
      oldDescription: 'Encrypt data.',
      newDescription: 'Encrypt and store data.',
    });
    expect(report.changes[2]).toMatchObject({
      summaryChanged: true,
      oldSummary: 'Re-encrypt a data key',
      newSummary: 'Rekey a data key',
      descriptionChanged: true,
      paramChanges: [{ kind: 'param-description-changed', paramName: 'context', paramLocation: 'query' }],
    });
    expect(report.behaviorChanges).toEqual([]);
    expect(report.summary).toEqual({ added: 0, removed: 0, modified: 3, breaking: 0, additive: 3, behaviorChanges: 0 });
    expect(contractChanges(before, after)).toEqual([]);
    expect(diffSpecs(before, structuredClone(before)).changes).toEqual([]);
  });

  it('make `oagen diff` exit 1, never 2, and print the text changes', async () => {
    const files = { old: await write('old.json', OLD), new: await write('new.json', NEW) };
    const error = (await diffCommand(files).catch((e: unknown) => e)) as { exitCode: number };
    expect(error.exitCode).toBe(1);
    const printed = JSON.parse(log.mock.calls[0]![0] as string);
    expect(printed.summary).toMatchObject({ modified: 3, breaking: 0, additive: 3 });
    expect(JSON.stringify(printed.changes)).toContain('Rekey a data key');
    // The same document on both sides still exits 0.
    const same = (await diffCommand({ old: files.old, new: files.old }).catch((e: unknown) => e)) as {
      exitCode: number;
    };
    expect(same.exitCode).toBe(0);
  });
});
