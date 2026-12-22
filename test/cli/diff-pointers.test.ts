import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';
import type { DiffReport } from '../../src/differ/types.js';

const base = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: {} };
const string = { type: 'string' };
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });
const body = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const response = (schema: unknown) => ({ description: 'ok', ...body(schema) });
const component = (schemas: Record<string, unknown>) => ({ ...base, components: { schemas } });
const temps = new Set<string>();

function files(old: unknown, next: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-pointers-'));
  temps.add(dir);
  const write = (name: string, value: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  return { old: write('old.json', old), new: write('new.json', next) };
}

async function report(
  old: unknown,
  next: unknown,
  opts: Partial<Parameters<typeof diffCommand>[0]> = {},
): Promise<DiffReport> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await expect(diffCommand({ ...files(old, next), sourcePointers: true, ...opts })).rejects.toMatchObject({
    exitCode: expect.any(Number),
  });
  const output = log.mock.calls.at(-1)?.[0];
  log.mockRestore();
  return JSON.parse(output);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  temps.clear();
});

describe('oagen diff document locations (#941)', () => {
  it('prints inline body fields and the added inline variant at their declarations by default', () => {
    const doc = (after: boolean) => {
      const animal = (kind: string) => object({ kind: { const: kind }, name: string });
      const oneOf = ['cat', 'dog', ...(after ? ['fish'] : [])].map(animal);
      return {
        ...base,
        paths: {
          '/pets': {
            post: {
              operationId: 'createPet',
              requestBody: body(object({ name: after ? { ...string, format: 'email' } : string })),
              responses: { 201: { description: 'ok' } },
            },
          },
          '/pets/{petId}': { get: { operationId: 'getPet', responses: { 200: response({ oneOf }) } } },
        },
      };
    };
    const { old, new: next } = files(doc(false), doc(true));
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        resolve(import.meta.dirname, '../../src/cli/index.ts'),
        'diff',
        '--sdk',
        '--old',
        old,
        '--new',
        next,
      ],
      { encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(1);
    const { changes } = JSON.parse(result.stdout) as DiffReport;
    const request = '/paths/~1pets/post/requestBody/content/application~1json/schema';
    expect(changes.find((c) => c.kind === 'model-modified')).toMatchObject({
      name: 'CreatePetRequest',
      oldPointer: request,
      newPointer: request,
      fieldChanges: [
        {
          kind: 'field-format-changed',
          oldPointer: request + '/properties/name',
          newPointer: request + '/properties/name',
        },
      ],
    });
    const added = changes.find((c) => c.kind === 'model-added');
    expect(added).toMatchObject({
      name: 'FishGetPetResponse',
      newPointer: '/paths/~1pets~1{petId}/get/responses/200/content/application~1json/schema/oneOf/2',
    });
    expect(added).not.toHaveProperty('oldPointer');
  });

  it('distinguishes component keys from transformed names, and old from new keys', async () => {
    const doc = (key: string) =>
      component({
        [key]: object({ id: string }),
        Owner: object({ pet: { $ref: '#/components/schemas/' + key } }),
      });
    const transformSpec = vi.fn((doc) => doc);
    const diff = await report(doc('Pet'), doc('Animal'), {
      transformSpec,
      schemaNameTransform: (name) => 'Api' + name,
    });
    expect(transformSpec).toHaveBeenCalledTimes(2);
    expect(diff.changes.find((c) => c.kind === 'model-renamed')).toMatchObject({
      kind: 'model-renamed',
      oldName: 'ApiPet',
      newName: 'ApiAnimal',
      oldPointer: '/components/schemas/Pet',
      newPointer: '/components/schemas/Animal',
    });
  });

  it('uses the original union index including null slots and the correct side for removals', async () => {
    const doc = (before: boolean) =>
      component({
        Pet: { oneOf: [string, { type: 'null' }, { type: 'integer' }, ...(before ? [{ type: 'boolean' }] : [])] },
        Status: { ...string, enum: before ? ['a', 'b'] : ['a', 'new', 'b'] },
        Profile: object(before ? { 'a/~': string } : {}),
      });
    const { changes } = await report(doc(true), doc(false));
    const changed = (name: string) => changes.find((c) => 'name' in c && c.name === name);
    expect(changed('Pet')).toMatchObject({
      variantChanges: [{ kind: 'variant-removed', oldPointer: '/components/schemas/Pet/oneOf/3' }],
    });
    expect(changed('Pet')).not.toHaveProperty('variantChanges.0.newPointer');
    expect(changed('Status')).toMatchObject({
      valueChanges: [{ kind: 'value-added', newPointer: '/components/schemas/Status/enum/1' }],
    });
    expect(changed('Profile')).toMatchObject({
      fieldChanges: [{ kind: 'field-removed', oldPointer: '/components/schemas/Profile/properties/a~1~0' }],
    });
  });

  it('uses paired variants even when their labels are identical', async () => {
    const doc = (values: number[]) =>
      component({
        Choice: { anyOf: values.map((maxLength) => ({ ...string, maxLength })) },
      });
    const { changes } = await report(doc([10, 20]), doc([15, 10]));
    expect(changes).toMatchObject([
      {
        variantChanges: [
          {
            kind: 'variant-constraints-changed',
            variant: 'string',
            oldPointer: '/components/schemas/Choice/anyOf/1',
            newPointer: '/components/schemas/Choice/anyOf/0',
          },
        ],
      },
    ]);
  });

  it('follows inherited parameters and moved status codes, folding header names on the old side', async () => {
    const doc = (after: boolean) => {
      const limit = { name: 'limit', in: 'query', deprecated: after, schema: { type: 'integer' } };
      const op = {
        operationId: 'listPets',
        tags: ['Pets'],
        parameters: after ? [limit] : [],
        responses: {
          [after ? 201 : 200]: {
            description: 'ok',
            headers: { [after ? 'x-Rate' : 'X-Rate']: { deprecated: after, schema: string } },
            ...(after ? body(string) : {}),
          },
        },
      };
      return {
        ...base,
        paths: { [after ? '/v2/pets' : '/pets']: { parameters: [{ ...limit, deprecated: false }], get: op } },
      };
    };
    const { changes, behaviorChanges } = await report(doc(false), doc(true));
    const old = '/paths/~1pets';
    const next = '/paths/~1v2~1pets/get';
    const oldResponse = old + '/get/responses/200';
    const newResponse = next + '/responses/201';
    const param = { oldPointer: old + '/parameters/0', newPointer: next + '/parameters/0' };
    const header = { oldPointer: oldResponse + '/headers/X-Rate', newPointer: newResponse + '/headers/x-Rate' };
    expect(changes).toMatchObject([
      {
        kind: 'operation-modified',
        oldPointer: old + '/get',
        newPointer: next,
        paramChanges: [param],
        responseHeaderChanges: [header, header],
        responseContentTypeChanges: [{ oldPointer: oldResponse, newPointer: newResponse }],
        responsePointers: { oldPointer: oldResponse, newPointer: newResponse },
      },
    ]);
    expect(behaviorChanges).toMatchObject([
      { node: 'parameter', ...param },
      { node: 'response-header', ...header },
    ]);
  });

  it('locates an added error response and a removed fallback beside their flags', async () => {
    const doc = (after: boolean) => ({
      ...base,
      paths: {
        '/pets': {
          get: {
            operationId: 'getPets',
            responses: {
              200: response(string),
              [after ? '404' : 'default']: response(string),
            },
          },
        },
      },
    });
    const { changes } = await report(doc(false), doc(true));
    const op = changes.find((c) => c.kind === 'operation-modified');
    expect(op?.responseEntryPointers).toEqual({
      404: { newPointer: '/paths/~1pets/get/responses/404' },
      default: { oldPointer: '/paths/~1pets/get/responses/default' },
    });
  });

  it('resolves component objects behind paths, requests, parameters and responses', async () => {
    const doc = (after: boolean) => {
      const param = { name: 'filter', in: 'query', schema: { ...string, deprecated: after } };
      const ref = (section: string) => ({ $ref: '#/components/' + section + '/Shared' });
      const operation = {
        operationId: 'send',
        parameters: [ref('parameters')],
        requestBody: ref('requestBodies'),
        responses: { default: ref('responses') },
      };
      return {
        ...base,
        paths: { '/pets': ref('pathItems') },
        components: {
          pathItems: { Shared: { post: operation } },
          parameters: { Shared: param },
          requestBodies: { Shared: { required: after, ...body(object({ id: string })) } },
          responses: { Shared: { description: 'retry', headers: { Retry: ref('headers') } } },
          headers: { Shared: { schema: string, deprecated: after } },
        },
      };
    };
    const { changes } = await report(doc(false), doc(true));
    expect(changes).toMatchObject([
      {
        oldPointer: '/components/pathItems/Shared/post',
        requestBodyPointers: { newPointer: '/components/requestBodies/Shared' },
        paramChanges: [{ newPointer: '/components/parameters/Shared' }],
        responseHeaderChanges: [{ fallback: 'default', oldPointer: '/components/headers/Shared' }],
      },
    ]);
  });

  it('points at webhook payloads and callback parameters below escaped runtime expressions', async () => {
    const doc = (after: boolean) => {
      const op = { responses: { 200: { description: 'ok' } } };
      const callback = { ...op, parameters: [{ name: 'X-Id', in: 'header', deprecated: after, schema: string }] };
      const hook = {
        ...op,
        requestBody: body(object({ id: { ...string, deprecated: after } })),
        callbacks: { notify: { '{$request.body#/url}': { post: callback } } },
      };
      return { ...base, webhooks: { 'pet/created': { post: hook } } };
    };
    const { changes } = await report(doc(false), doc(true));
    const hook = '/webhooks/pet~1created/post';
    const callback = hook + '/callbacks/notify/{$request.body#~1url}/post';
    expect(changes.find((c) => c.kind === 'model-modified')).toMatchObject({
      fieldChanges: [{ newPointer: hook + '/requestBody/content/application~1json/schema/properties/id' }],
    });
    expect(changes.find((c) => c.kind === 'callback-modified')).toMatchObject({
      oldPointer: callback,
      newPointer: callback,
      paramChanges: [{ oldPointer: callback + '/parameters/0' }],
    });
  });

  it('locates an explicit form encoding even when the other side used a default', async () => {
    const doc = (after: boolean) => ({
      ...base,
      paths: {
        '/pets': {
          post: {
            operationId: 'createPet',
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: object({ tags: { type: 'array', items: string } }),
                  ...(after && { encoding: { tags: { explode: false } } }),
                },
              },
            },
            responses: { 201: { description: 'ok' } },
          },
        },
      },
    });
    const { changes } = await report(doc(false), doc(true));
    const op = changes.find((c) => c.kind === 'operation-modified');
    const part = op?.requestBodyContentTypeChange?.encodingChanges?.[0];
    expect(part?.newPointer).toBe(
      '/paths/~1pets/post/requestBody/content/application~1x-www-form-urlencoded/encoding/tags',
    );
    expect(part).not.toHaveProperty('oldPointer');
  });

  it('uses the matched entry even when two servers have the same URL', async () => {
    const server = (region: string) => ({
      url: 'https://{region}.example.com',
      variables: { region: { default: region } },
    });
    const { changes } = await report(
      { ...base, servers: [server('eu'), server('us')] },
      { ...base, servers: [server('ca'), server('eu')] },
    );
    expect(changes.find((c) => c.kind === 'server-modified')).toMatchObject({
      oldPointer: '/servers/1',
      newPointer: '/servers/0',
      variableChanges: [
        { oldPointer: '/servers/1/variables/region/default', newPointer: '/servers/0/variables/region/default' },
      ],
    });
  });
});

describe('locations of normalized response ranges and pattern maps (#941)', () => {
  it('links each response and its headers using the spelling on that side', async () => {
    const doc = (after: boolean) => ({
      ...base,
      paths: {
        '/pets': {
          get: {
            operationId: 'getPets',
            responses: {
              200: response(string),
              [after ? '4Xx' : '4xx']: {
                ...response(after ? { type: 'integer' } : string),
                headers: { 'X-Count': { schema: after ? { type: 'integer' } : string } },
              },
            },
          },
        },
      },
    });
    const { changes } = await report(doc(false), doc(true));
    const oldPointer = '/paths/~1pets/get/responses/4xx';
    const newPointer = '/paths/~1pets/get/responses/4Xx';
    expect(changes.find((change) => change.kind === 'operation-modified')).toMatchObject({
      responseEntryPointers: { '4XX': { oldPointer, newPointer } },
      responseHeaderChanges: [
        { oldPointer: oldPointer + '/headers/X-Count', newPointer: newPointer + '/headers/X-Count' },
      ],
    });
  });
  it.each([true, false, { $ref: '#/components/schemas/Any' }])(
    'uses the first pattern when additionalProperties is %j',
    async (additionalProperties) => {
      const doc = (after: boolean) => ({
        ...base,
        components: { schemas: { Any: true } },
        paths: {
          '/pets': {
            post: {
              operationId: 'createPet',
              requestBody: body({
                type: 'object',
                additionalProperties,
                patternProperties: { '^x/': object({ name: after ? { ...string, format: 'email' } : string }) },
              }),
              responses: { 201: { description: 'ok' } },
            },
          },
        },
      });
      const { changes } = await report(doc(false), doc(true));
      const pointer = '/paths/~1pets/post/requestBody/content/application~1json/schema/patternProperties/^x~1';
      const field = pointer + '/properties/name';
      expect(changes.find((change) => change.kind === 'model-modified')).toMatchObject({
        oldPointer: pointer,
        newPointer: pointer,
        fieldChanges: [{ oldPointer: field, newPointer: field }],
      });
    },
  );
});
