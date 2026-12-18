import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffOperations } from '../../src/differ/operations.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import { extractOperations } from '../../src/parser/operations.js';
import type {
  ApiSpec,
  Operation,
  ResponseContent,
  ResponseHeader,
  SuccessResponse,
  TypeRef,
} from '../../src/ir/types.js';

const listUsers: Operation = {
  name: 'listUsers',
  httpMethod: 'get',
  path: '/users',
  pathParams: [],
  queryParams: [
    { name: 'cursor', type: { kind: 'primitive', type: 'string' }, required: false },
    { name: 'limit', type: { kind: 'primitive', type: 'integer' }, required: false },
  ],
  headerParams: [],
  response: { kind: 'array', items: { kind: 'model', name: 'User' } },
  errors: [],
  pagination: { strategy: 'cursor', param: 'cursor', dataPath: 'data', itemType: { kind: 'model', name: 'User' } },
  injectIdempotencyKey: false,
};

const getUser: Operation = {
  name: 'getUser',
  httpMethod: 'get',
  path: '/users/{user_id}',
  pathParams: [{ name: 'user_id', type: { kind: 'primitive', type: 'string' }, required: true }],
  queryParams: [],
  headerParams: [],
  response: { kind: 'model', name: 'User' },
  errors: [],
  injectIdempotencyKey: false,
};

describe('diffOperations — response content types', () => {
  const string: TypeRef = { kind: 'primitive', type: 'string' };
  const binary: TypeRef = { kind: 'primitive', type: 'string', format: 'binary' };
  const contents = (entries: Array<[string, TypeRef]>): ResponseContent[] =>
    entries.map(([contentType, type]) => ({ contentType, type }));
  /** The issue's card operation, as the parser builds it: `response` is the PDF, the entry for it shares the object. */
  const card = (entries: Array<[string, TypeRef]>, over: Partial<Operation> = {}): Operation => ({
    name: 'renderPetCard',
    httpMethod: 'get',
    path: '/pets/{petId}/card',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: binary,
    responseContentTypes: entries.map(([contentType]) => contentType),
    responseContents: contents(entries),
    errors: [],
    injectIdempotencyKey: false,
    ...over,
  });

  it('reports a removed media type as breaking', () => {
    const changes = diffOperations(
      'Pets',
      [
        card([
          ['text/html', string],
          ['application/pdf', binary],
        ]),
      ],
      [card([['application/pdf', binary]])],
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'operation-modified',
      responseChanged: false,
      responseContentTypesChanged: true,
      responseContentTypeChanges: [{ added: [], removed: ['text/html'], retyped: [], classification: 'breaking' }],
      classification: 'breaking',
    });
    // A hand-built lone 2xx that carries no `responseStatusCode` reports none.
    expect(
      Object.keys((changes[0] as { responseContentTypeChanges: object[] }).responseContentTypeChanges[0]),
    ).not.toContain('statusCode');
  });

  it('pairs entries by status code across a primary change, and reports a vanished 2xx as its formats removed (Greptile)', () => {
    // Old: 200 (PDF) primary, 201 (PDF + HTML). New: the 200 is gone and the 201,
    // now the lone 2xx, dropped HTML. This hand-built lone 2xx carries no
    // `responseStatusCode`, so the new primary pairs with the old primary
    // by shape (PDF vs PDF: nothing), and the
    // old 201 — which nothing else reports — is reported with its formats removed.
    const pdf = contents([['application/pdf', binary]]);
    const pdfHtml = contents([
      ['application/pdf', binary],
      ['text/html', string],
    ]);
    const old = card([['application/pdf', binary]], {
      successResponses: [
        { statusCode: 200, type: binary, contentTypes: ['application/pdf'], contents: pdf },
        { statusCode: 201, type: binary, contentTypes: ['application/pdf', 'text/html'], contents: pdfHtml },
      ],
    });
    (old.responseContents as ResponseContent[]) = pdf;
    const next = card([['application/pdf', binary]]);
    const changes = diffOperations('Pets', [old], [next]);
    expect(changes[0]).toMatchObject({
      responseContentTypesChanged: true,
      responseContentTypeChanges: [
        {
          statusCode: 201,
          added: [],
          removed: ['application/pdf', 'text/html'],
          retyped: [],
          classification: 'breaking',
        },
      ],
      classification: 'breaking',
    });

    // Both sides listing several 2xx: the primary pairs by its own code even when it moves.
    const oldTwo = card([['application/pdf', binary]], {
      successResponses: [
        { statusCode: 200, type: binary, contentTypes: ['application/pdf'], contents: pdf },
        { statusCode: 201, type: binary, contentTypes: ['application/pdf', 'text/html'], contents: pdfHtml },
      ],
    });
    (oldTwo.responseContents as ResponseContent[]) = pdf;
    const newPrimary201 = card([['application/pdf', binary]], {
      successResponses: [
        { statusCode: 201, type: binary, contentTypes: ['application/pdf'], contents: pdf },
        { statusCode: 202, type: { kind: 'primitive', type: 'unknown' } },
      ],
    });
    (newPrimary201.responseContents as ResponseContent[]) = pdf;
    const moved = diffOperations('Pets', [oldTwo], [newPrimary201]);
    expect(moved[0]).toMatchObject({
      responseContentTypeChanges: [
        { statusCode: 201, added: [], removed: ['text/html'], retyped: [], classification: 'breaking' },
        { statusCode: 200, added: [], removed: ['application/pdf'], retyped: [], classification: 'breaking' },
      ],
    });
  });

  it('pairs a lone 2xx with the entry that still offers its media types, not blindly with the other primary (Greptile)', () => {
    const pdf = contents([['application/pdf', binary]]);
    const pdfHtml = contents([
      ['application/pdf', binary],
      ['text/html', string],
    ]);
    // Old: a lone 201 offering PDF and HTML. New: a 200 offering PDF is added
    // and the 201 is untouched. The lone 201 pairs with the new 201, which
    // offers its media types, so the added 200 is not read as the 201 having
    // lost HTML: nothing changed for callers.
    const lone = card([
      ['application/pdf', binary],
      ['text/html', string],
    ]);
    const withAdded200 = card([['application/pdf', binary]], {
      successResponses: [
        { statusCode: 200, type: binary, contentTypes: ['application/pdf'], contents: pdf },
        { statusCode: 201, type: binary, contentTypes: ['application/pdf', 'text/html'], contents: pdfHtml },
      ],
    });
    (withAdded200.responseContents as ResponseContent[]) = pdf;
    expect(diffOperations('Pets', [lone], [withAdded200])).toEqual([]);

    // The other way round, the lone 201 pairs with the old 201, and the 200 that
    // is gone is reported with its formats removed.
    expect(diffOperations('Pets', [withAdded200], [lone])[0]).toMatchObject({
      responseContentTypeChanges: [
        { statusCode: 200, added: [], removed: ['application/pdf'], retyped: [], classification: 'breaking' },
      ],
      classification: 'breaking',
    });

    // When no entry offers the lone 2xx's media types any more, it pairs with
    // the other primary, and the formats that are gone are still reported.
    const htmlDropped = card([['application/pdf', binary]], {
      successResponses: [
        { statusCode: 200, type: binary, contentTypes: ['application/pdf'], contents: pdf },
        { statusCode: 201, type: binary, contentTypes: ['application/pdf'], contents: pdf },
      ],
    });
    (htmlDropped.responseContents as ResponseContent[]) = pdf;
    expect(diffOperations('Pets', [lone], [htmlDropped])[0]).toMatchObject({
      responseContentTypeChanges: [
        { statusCode: 200, added: [], removed: ['text/html'], retyped: [], classification: 'breaking' },
      ],
      classification: 'breaking',
    });
  });

  it('reports the own body of a lone 2xx that pairs with an old alternate entry, which responseChanged does not compare (Greptile)', () => {
    const integer: TypeRef = { kind: 'primitive', type: 'integer' };
    // Old: 200 (JSON string + HTML) primary, 201 (JSON integer). New: a lone
    // 201 (JSON string). `responseChanged` compares the two primaries — string
    // on both sides — so the 201's integer-to-string change is only ever seen
    // by this pairing, and must not be suppressed as covered elsewhere.
    const old = card(
      [
        ['application/json', string],
        ['text/html', string],
      ],
      {
        successResponses: [
          {
            statusCode: 200,
            type: string,
            contentTypes: ['application/json', 'text/html'],
            contents: contents([
              ['application/json', string],
              ['text/html', string],
            ]),
          },
          {
            statusCode: 201,
            type: integer,
            contentTypes: ['application/json'],
            contents: contents([['application/json', integer]]),
          },
        ],
      },
    );
    (old.responseContents as ResponseContent[]) = old.successResponses![0].contents!;
    old.response = old.successResponses![0].type;
    const next = card([['application/json', string]], { response: string });
    next.responseContents![0].type = next.response;
    const changes = diffOperations('Pets', [old], [next]);
    expect(changes[0]).toMatchObject({
      responseChanged: false,
      responseContentTypesChanged: true,
      responseContentTypeChanges: [
        { added: [], removed: [], retyped: ['application/json'], classification: 'breaking' },
        {
          statusCode: 200,
          added: [],
          removed: ['application/json', 'text/html'],
          retyped: [],
          classification: 'breaking',
        },
      ],
      classification: 'breaking',
    });
    expect(
      Object.keys((changes[0] as { responseContentTypeChanges: object[] }).responseContentTypeChanges[0]),
    ).not.toContain('statusCode');
  });

  it('covers the default and range responses by key, reported with `fallback` in place of a status code', () => {
    const integer: TypeRef = { kind: 'primitive', type: 'integer' };
    const problem: TypeRef = { kind: 'model', name: 'Problem' };
    const withFallbacks = (defaultTypes: Array<[string, TypeRef]>, rangeTypes: Array<[string, TypeRef]>): Operation =>
      card([['application/pdf', binary]], {
        defaultResponse: {
          type: problem,
          contentTypes: defaultTypes.map(([contentType]) => contentType),
          contents: contents(defaultTypes),
        },
        rangeResponses: [
          {
            range: '4XX',
            type: problem,
            contentTypes: rangeTypes.map(([contentType]) => contentType),
            contents: contents(rangeTypes),
          },
        ],
      });
    const old = withFallbacks(
      [
        ['application/json', problem],
        ['text/plain', string],
      ],
      [['application/json', problem]],
    );
    const next = withFallbacks(
      [['application/json', problem]],
      [
        ['application/json', problem],
        ['application/yaml', integer],
      ],
    );
    expect(diffOperations('Pets', [old], [next])[0]).toMatchObject({
      fallbackResponsesChanged: false,
      responseContentTypesChanged: true,
      responseContentTypeChanges: [
        { fallback: 'default', added: [], removed: ['text/plain'], retyped: [], classification: 'breaking' },
        { fallback: '4XX', added: ['application/yaml'], removed: [], retyped: [], classification: 'additive' },
      ],
      classification: 'breaking',
    });
    const [lost] = (diffOperations('Pets', [old], [next])[0] as { responseContentTypeChanges: object[] })
      .responseContentTypeChanges;
    expect(Object.keys(lost)).not.toContain('statusCode');

    // A fallback only one spec declares is the fallback diff's business, not a media-type change.
    const none = card([['application/pdf', binary]]);
    expect(diffOperations('Pets', [old], [none])[0]).toMatchObject({
      fallbackResponsesChanged: true,
      responseContentTypesChanged: false,
    });
  });

  it('reports an added media type as additive', () => {
    const changes = diffOperations(
      'Pets',
      [card([['application/pdf', binary]])],
      [
        card([
          ['application/pdf', binary],
          ['text/html', string],
        ]),
      ],
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      responseContentTypesChanged: true,
      responseContentTypeChanges: [{ added: ['text/html'], removed: [], retyped: [], classification: 'additive' }],
      classification: 'additive',
    });
  });

  it('reports a retyped secondary media type as breaking', () => {
    const changes = diffOperations(
      'Pets',
      [
        card([
          ['text/html', string],
          ['application/pdf', binary],
        ]),
      ],
      [
        card([
          ['text/html', { kind: 'model', name: 'CardPage' }],
          ['application/pdf', binary],
        ]),
      ],
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      responseChanged: false,
      responseContentTypeChanges: [{ added: [], removed: [], retyped: ['text/html'], classification: 'breaking' }],
      classification: 'breaking',
    });
  });

  it('reports no change for the same media types in another order', () => {
    const changes = diffOperations(
      'Pets',
      [
        card([
          ['text/html', string],
          ['application/pdf', binary],
        ]),
      ],
      [
        card([
          ['application/pdf', binary],
          ['text/html', string],
        ]),
      ],
    );
    expect(changes).toHaveLength(0);
  });

  it("does not report the primary media type's own retyping a second time", () => {
    const report: TypeRef = { kind: 'model', name: 'Report' };
    const thing: TypeRef = { kind: 'model', name: 'Thing' };
    const changes = diffOperations(
      'Reports',
      [card([['application/json', report]], { name: 'getReport', response: report })],
      [card([['application/json', thing]], { name: 'getReport', response: thing })],
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      responseChanged: true,
      responseContentTypesChanged: false,
      responseContentTypeChanges: [],
      classification: 'breaking',
    });
  });

  it('covers error entries, by status code, in both directions', () => {
    const error: TypeRef = { kind: 'model', name: 'Error' };
    const withError = (entries: Array<[string, TypeRef]>) =>
      card([['application/pdf', binary]], {
        errors: [
          {
            statusCode: 404,
            type: error,
            contentTypes: entries.map(([contentType]) => contentType),
            contents: contents(entries),
          },
        ],
      });
    const both = withError([
      ['application/json', error],
      ['text/html', string],
    ]);
    const jsonOnly = withError([['application/json', error]]);

    const dropped = diffOperations('Pets', [both], [jsonOnly]);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      errorsChanged: false,
      responseContentTypeChanges: [{ statusCode: 404, removed: ['text/html'], classification: 'breaking' }],
      classification: 'breaking',
    });

    const gained = diffOperations('Pets', [jsonOnly], [both]);
    expect(gained).toHaveLength(1);
    expect(gained[0]).toMatchObject({
      responseContentTypeChanges: [{ statusCode: 404, added: ['text/html'], classification: 'additive' }],
      classification: 'additive',
    });
  });

  it('covers alternate 2xx entries by status code, listing the primary once', () => {
    const job: TypeRef = { kind: 'model', name: 'Job' };
    const startJob = (created: Array<[string, TypeRef]>): Operation => {
      const primary = contents([['application/json', job]]);
      return card([], {
        name: 'startJob',
        httpMethod: 'post',
        path: '/jobs',
        response: job,
        responseContentTypes: ['application/json'],
        responseContents: primary,
        successResponses: [
          { statusCode: 200, type: job, contentTypes: ['application/json'], contents: primary },
          {
            statusCode: 201,
            type: job,
            contentTypes: created.map(([contentType]) => contentType),
            contents: contents(created),
          },
        ],
      });
    };
    const changes = diffOperations(
      'Jobs',
      [startJob([['application/json', job]])],
      [
        startJob([
          ['application/json', job],
          ['application/x-ndjson', string],
        ]),
      ],
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      responseChanged: false,
      responseContentTypeChanges: [{ statusCode: 201, added: ['application/x-ndjson'], classification: 'additive' }],
      classification: 'additive',
    });
  });
});

describe('diffOperations — response content types, as the parser builds them', () => {
  /** The operations the parser extracts from an inline paths object. */
  const parsed = (paths: Record<string, unknown>): Operation[] =>
    extractOperations(paths as never).services.flatMap((s) => s.operations);
  const ref = (name: string) => ({ schema: { $ref: `#/components/schemas/${name}` } });

  const card = (notFound: Record<string, unknown>) => ({
    '/pets/{petId}/card': {
      get: {
        operationId: 'renderPetCard',
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
          },
          '404': { description: 'missing', content: notFound },
        },
      },
    },
  });
  const jsonAndHtml = card({ 'application/json': ref('Error'), 'text/html': { schema: { type: 'string' } } });
  // A lone application/json error with a schema carries no lists in the IR.
  const jsonOnly = card({ 'application/json': ref('Error') });

  it('reports a 404 that loses text/html but keeps its JSON schema as breaking, though the IR drops its lists', () => {
    expect(parsed(jsonOnly)[0].errors[0].contentTypes).toBeUndefined();
    const changes = diffOperations('Pets', parsed(jsonAndHtml), parsed(jsonOnly));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      errorsChanged: false,
      responseContentTypesChanged: true,
      responseContentTypeChanges: [
        { statusCode: 404, added: [], removed: ['text/html'], retyped: [], classification: 'breaking' },
      ],
      classification: 'breaking',
    });
  });

  it('reports a listless JSON-only 404 that gains text/html as additive', () => {
    const changes = diffOperations('Pets', parsed(jsonOnly), parsed(jsonAndHtml));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      errorsChanged: false,
      responseContentTypeChanges: [
        { statusCode: 404, added: ['text/html'], removed: [], retyped: [], classification: 'additive' },
      ],
      classification: 'additive',
    });
  });

  it('reports nothing for a listless JSON-only error on both sides', () => {
    expect(diffOperations('Pets', parsed(jsonOnly), parsed(jsonOnly))).toHaveLength(0);
  });

  it('reports an alternate 2xx whose own body and vendor body both change, which no other comparison covers', () => {
    const startJob = (type: string) => ({
      '/jobs': {
        post: {
          operationId: 'startJob',
          responses: {
            '200': { description: 'running', content: { 'application/json': ref('Job') } },
            '201': {
              description: 'started',
              content: { 'application/json': { schema: { type } }, 'application/vnd.job+json': { schema: { type } } },
            },
          },
        },
      },
    });
    const changes = diffOperations('Jobs', parsed(startJob('string')), parsed(startJob('integer')));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      responseChanged: false,
      responseContentTypeChanges: [
        { statusCode: 201, retyped: ['application/json', 'application/vnd.job+json'], classification: 'breaking' },
      ],
      classification: 'breaking',
    });
  });

  it('reports a secondary body that comes to equal the primary type on one side only', () => {
    const report = (vendor: string) => ({
      '/reports': {
        get: {
          operationId: 'getReport',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': ref('Report'), 'application/vnd.report+json': ref(vendor) },
            },
          },
        },
      },
    });
    const changes = diffOperations('Reports', parsed(report('Thing')), parsed(report('Report')));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      responseChanged: false,
      responseContentTypeChanges: [
        { added: [], removed: [], retyped: ['application/vnd.report+json'], classification: 'breaking' },
      ],
      classification: 'breaking',
    });
  });

  it("leaves the primary's own retype to responseChanged even when its secondary body is identical", () => {
    const report = (primary: string) => ({
      '/reports': {
        get: {
          operationId: 'getReport',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': ref(primary), 'application/json; charset=utf-8': ref(primary) },
            },
          },
        },
      },
    });
    const changes = diffOperations('Reports', parsed(report('Report')), parsed(report('Thing')));
    expect(changes).toHaveLength(1);
    // The charset variant is a separate object, so it is not the own entry and its retype is reported.
    expect(changes[0]).toMatchObject({
      responseChanged: true,
      responseContentTypeChanges: [{ retyped: ['application/json; charset=utf-8'], classification: 'breaking' }],
      classification: 'breaking',
    });
  });
});

describe('diffOperations', () => {
  it('returns empty for identical operations', () => {
    const changes = diffOperations('Users', [listUsers, getUser], [listUsers, getUser]);
    expect(changes).toHaveLength(0);
  });

  it('detects operation added', () => {
    const changes = diffOperations('Users', [listUsers], [listUsers, getUser]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'operation-added',
      serviceName: 'Users',
      operationName: 'getUser',
      classification: 'additive',
    });
  });

  it('detects operation removed', () => {
    const changes = diffOperations('Users', [listUsers, getUser], [listUsers]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'operation-removed',
      serviceName: 'Users',
      operationName: 'getUser',
      classification: 'breaking',
    });
  });

  it('detects param added (optional = additive)', () => {
    const modified: Operation = {
      ...listUsers,
      queryParams: [
        ...listUsers.queryParams,
        { name: 'filter', type: { kind: 'primitive', type: 'string' }, required: false },
      ],
    };
    const changes = diffOperations('Users', [listUsers], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].classification).toBe('additive');
      expect(changes[0].paramChanges[0]).toMatchObject({
        kind: 'param-added',
        paramName: 'filter',
        classification: 'additive',
      });
    }
  });

  it('detects param added (required = breaking)', () => {
    const modified: Operation = {
      ...listUsers,
      queryParams: [
        ...listUsers.queryParams,
        { name: 'org_id', type: { kind: 'primitive', type: 'string' }, required: true },
      ],
    };
    const changes = diffOperations('Users', [listUsers], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects param removed (breaking)', () => {
    const modified: Operation = {
      ...listUsers,
      queryParams: [listUsers.queryParams[0]],
    };
    const changes = diffOperations('Users', [listUsers], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].classification).toBe('breaking');
      expect(changes[0].paramChanges[0]).toMatchObject({ kind: 'param-removed', paramName: 'limit' });
    }
  });

  it('detects response type changed (breaking)', () => {
    const modified: Operation = {
      ...getUser,
      response: { kind: 'model', name: 'Team' },
    };
    const changes = diffOperations('Users', [getUser], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].responseChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects param type changed (breaking)', () => {
    const modified: Operation = {
      ...listUsers,
      queryParams: listUsers.queryParams.map((p) =>
        p.name === 'limit' ? { ...p, type: { kind: 'primitive' as const, type: 'string' as const } } : p,
      ),
    };
    const changes = diffOperations('Users', [listUsers], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].paramChanges[0]).toMatchObject({ kind: 'param-type-changed', paramName: 'limit' });
    }
  });

  it('classifies adding format to a primitive param as additive (param-format-changed)', () => {
    const modified: Operation = {
      ...listUsers,
      queryParams: listUsers.queryParams.map((p) =>
        p.name === 'cursor'
          ? { ...p, type: { kind: 'primitive' as const, type: 'string' as const, format: 'uuid' } }
          : p,
      ),
    };
    const changes = diffOperations('Users', [listUsers], [modified]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'operation-modified', classification: 'additive' });
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].paramChanges[0]).toMatchObject({
        kind: 'param-format-changed',
        paramName: 'cursor',
        classification: 'additive',
      });
      expect(changes[0].paramChanges[0].details).toContain('uuid');
    }
  });

  it('still reports a real param base-type change as breaking', () => {
    const modified: Operation = {
      ...listUsers,
      queryParams: listUsers.queryParams.map((p) =>
        p.name === 'limit'
          ? { ...p, type: { kind: 'primitive' as const, type: 'string' as const, format: 'int64' } }
          : p,
      ),
    };
    const changes = diffOperations('Users', [listUsers], [modified]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'operation-modified', classification: 'breaking' });
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].paramChanges[0]).toMatchObject({ kind: 'param-type-changed', paramName: 'limit' });
    }
  });

  it('detects param required changed', () => {
    const modified: Operation = {
      ...listUsers,
      queryParams: listUsers.queryParams.map((p) => (p.name === 'cursor' ? { ...p, required: true } : p)),
    };
    const changes = diffOperations('Users', [listUsers], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].paramChanges[0]).toMatchObject({
        kind: 'param-required-changed',
        paramName: 'cursor',
        classification: 'breaking',
      });
    }
  });

  it('detects header param changes', () => {
    const withHeader: Operation = {
      ...getUser,
      headerParams: [{ name: 'X-Request-Id', type: { kind: 'primitive', type: 'string' }, required: false }],
    };
    const changes = diffOperations('Users', [getUser], [withHeader]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].paramChanges[0]).toMatchObject({ kind: 'param-added', paramName: 'X-Request-Id' });
    }
  });

  it('detects requestBody added (breaking)', () => {
    const withBody: Operation = {
      ...getUser,
      requestBody: { kind: 'model', name: 'UpdateUser' },
      requestBodyRequired: true,
    };
    const changes = diffOperations('Users', [getUser], [withBody]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].requestBodyChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects requestBody removed (breaking)', () => {
    const withBody: Operation = { ...getUser, requestBody: { kind: 'model', name: 'UpdateUser' } };
    const changes = diffOperations('Users', [withBody], [getUser]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].requestBodyChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects requestBody type changed (breaking)', () => {
    const old: Operation = { ...getUser, requestBody: { kind: 'model', name: 'CreateUser' } };
    const modified: Operation = { ...getUser, requestBody: { kind: 'model', name: 'UpdateUser' } };
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].requestBodyChanged).toBe(true);
    }
  });

  it('detects httpMethod changed (breaking)', () => {
    const modified: Operation = { ...getUser, httpMethod: 'post' };
    const changes = diffOperations('Users', [getUser], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].httpMethodChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects path changed (breaking)', () => {
    const modified: Operation = { ...getUser, path: '/v2/users/{user_id}' };
    const changes = diffOperations('Users', [getUser], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].pathChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects paginated true→false as breaking', () => {
    const modified: Operation = { ...listUsers, pagination: undefined };
    const changes = diffOperations('Users', [listUsers], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].paginatedChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects paginated false→true as additive', () => {
    const modified: Operation = {
      ...getUser,
      pagination: {
        strategy: 'cursor',
        param: 'after',
        dataPath: 'data',
        itemType: { kind: 'primitive', type: 'string' },
      },
    };
    const changes = diffOperations('Users', [getUser], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].paginatedChanged).toBe(true);
      expect(changes[0].classification).toBe('additive');
    }
  });

  it('detects injectIdempotencyKey true→false as breaking', () => {
    const idempotentOp: Operation = { ...getUser, injectIdempotencyKey: true };
    const modified: Operation = { ...getUser, injectIdempotencyKey: false };
    const changes = diffOperations('Users', [idempotentOp], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].injectIdempotencyKeyChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects injectIdempotencyKey false→true as additive', () => {
    const modified: Operation = { ...getUser, injectIdempotencyKey: true };
    const changes = diffOperations('Users', [getUser], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].injectIdempotencyKeyChanged).toBe(true);
      expect(changes[0].classification).toBe('additive');
    }
  });

  it('detects a default response added as additive', () => {
    const modified: Operation = { ...getUser, defaultResponse: { type: { kind: 'model', name: 'ApiError' } } };
    const changes = diffOperations('Users', [getUser], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].fallbackResponsesChanged).toBe(true);
      expect(changes[0].errorsChanged).toBe(false);
      expect(changes[0].classification).toBe('additive');
    }
  });

  it('detects a default response removed as breaking', () => {
    const withDefault: Operation = { ...getUser, defaultResponse: { type: { kind: 'model', name: 'ApiError' } } };
    const changes = diffOperations('Users', [withDefault], [getUser]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].fallbackResponsesChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects a default response type changed as breaking', () => {
    const before: Operation = { ...getUser, defaultResponse: { type: { kind: 'model', name: 'ApiError' } } };
    const after: Operation = { ...getUser, defaultResponse: { type: { kind: 'model', name: 'Problem' } } };
    const changes = diffOperations('Users', [before], [after]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].fallbackResponsesChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects a range response added as additive and one removed as breaking', () => {
    const withRange: Operation = {
      ...getUser,
      rangeResponses: [{ range: '5XX', type: { kind: 'model', name: 'Outage' } }],
    };
    const added = diffOperations('Users', [getUser], [withRange]);
    expect(added).toHaveLength(1);
    if (added[0].kind === 'operation-modified') {
      expect(added[0].fallbackResponsesChanged).toBe(true);
      expect(added[0].classification).toBe('additive');
    }
    const removed = diffOperations('Users', [withRange], [getUser]);
    expect(removed).toHaveLength(1);
    if (removed[0].kind === 'operation-modified') {
      expect(removed[0].fallbackResponsesChanged).toBe(true);
      expect(removed[0].classification).toBe('breaking');
    }
  });

  it('detects no change when fallback responses are the same, or bodiless on both sides', () => {
    const before: Operation = {
      ...getUser,
      defaultResponse: { type: { kind: 'model', name: 'ApiError' } },
      rangeResponses: [{ range: '4XX' }],
    };
    const after: Operation = {
      ...getUser,
      defaultResponse: { type: { kind: 'model', name: 'ApiError' } },
      rangeResponses: [{ range: '4XX' }],
    };
    expect(diffOperations('Users', [before], [after])).toHaveLength(0);
  });

  it('detects error responses added as additive', () => {
    const modified: Operation = {
      ...getUser,
      errors: [{ statusCode: 404, type: { kind: 'model', name: 'NotFoundError' } }],
    };
    const changes = diffOperations('Users', [getUser], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].errorsChanged).toBe(true);
      expect(changes[0].classification).toBe('additive');
    }
  });

  it('detects error responses removed as breaking', () => {
    const withErrors: Operation = {
      ...getUser,
      errors: [{ statusCode: 404, type: { kind: 'model', name: 'NotFoundError' } }],
    };
    const changes = diffOperations('Users', [withErrors], [getUser]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].errorsChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects error response type changed as breaking', () => {
    const old: Operation = {
      ...getUser,
      errors: [{ statusCode: 404, type: { kind: 'model', name: 'NotFoundError' } }],
    };
    const modified: Operation = {
      ...getUser,
      errors: [{ statusCode: 404, type: { kind: 'model', name: 'GenericError' } }],
    };
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].errorsChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('classifies as breaking when error code added AND removed simultaneously (breaking wins)', () => {
    const old: Operation = {
      ...getUser,
      errors: [{ statusCode: 401, type: { kind: 'model', name: 'UnauthorizedError' } }],
    };
    const modified: Operation = {
      ...getUser,
      errors: [{ statusCode: 404, type: { kind: 'model', name: 'NotFoundError' } }],
    };
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].errorsChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('classifies as breaking when shared error code has type added where none existed', () => {
    const old: Operation = {
      ...getUser,
      errors: [{ statusCode: 422 }],
    };
    const modified: Operation = {
      ...getUser,
      errors: [{ statusCode: 422, type: { kind: 'model', name: 'ValidationError' } }],
    };
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].errorsChanged).toBe(true);
      expect(changes[0].classification).toBe('breaking');
    }
  });

  it('detects no change when shared error code has both types undefined', () => {
    const old: Operation = {
      ...getUser,
      errors: [{ statusCode: 500 }],
    };
    const modified: Operation = {
      ...getUser,
      errors: [{ statusCode: 500 }],
    };
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(0);
  });

  it('detects no change when both error arrays are empty', () => {
    const old: Operation = { ...getUser, errors: [] };
    const modified: Operation = { ...getUser, errors: [] };
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(0);
  });

  it('detects param default removed (breaking behavior change)', () => {
    const orderParam = {
      name: 'order',
      type: { kind: 'primitive' as const, type: 'string' as const },
      required: false,
      default: 'desc',
    };
    const old: Operation = { ...listUsers, queryParams: [...listUsers.queryParams, orderParam] };
    const modified: Operation = {
      ...listUsers,
      queryParams: [...listUsers.queryParams, { ...orderParam, default: undefined }],
    };
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      expect(changes[0].classification).toBe('breaking');
      const defaultChange = changes[0].paramChanges.find((pc) => pc.kind === 'param-default-changed');
      expect(defaultChange).toMatchObject({
        kind: 'param-default-changed',
        paramName: 'order',
        classification: 'breaking',
        oldDefault: 'desc',
        newDefault: null,
        paramLocation: 'query',
      });
    }
  });

  it('detects param default value changed (breaking behavior change)', () => {
    const limitParam = {
      name: 'limit',
      type: { kind: 'primitive' as const, type: 'integer' as const },
      required: false,
      default: 10,
    };
    const old: Operation = {
      ...listUsers,
      queryParams: [listUsers.queryParams[0], limitParam],
    };
    const modified: Operation = {
      ...listUsers,
      queryParams: [listUsers.queryParams[0], { ...limitParam, default: 50 }],
    };
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(1);
    if (changes[0].kind === 'operation-modified') {
      const defaultChange = changes[0].paramChanges.find((pc) => pc.kind === 'param-default-changed');
      expect(defaultChange).toMatchObject({
        kind: 'param-default-changed',
        paramName: 'limit',
        oldDefault: '10',
        newDefault: '50',
      });
    }
  });

  it('does not emit param-default-changed when default is unchanged', () => {
    const orderParam = {
      name: 'order',
      type: { kind: 'primitive' as const, type: 'string' as const },
      required: false,
      default: 'desc',
    };
    const op: Operation = { ...listUsers, queryParams: [...listUsers.queryParams, orderParam] };
    const changes = diffOperations('Users', [op], [op]);
    expect(changes).toHaveLength(0);
  });

  it('detects param default added (also a behavior change)', () => {
    const orderParam = {
      name: 'order',
      type: { kind: 'primitive' as const, type: 'string' as const },
      required: false,
    };
    const old: Operation = { ...listUsers, queryParams: [...listUsers.queryParams, orderParam] };
    const modified: Operation = {
      ...listUsers,
      queryParams: [...listUsers.queryParams, { ...orderParam, default: 'asc' }],
    };
    const changes = diffOperations('Users', [old], [modified]);
    if (changes[0].kind === 'operation-modified') {
      const defaultChange = changes[0].paramChanges.find((pc) => pc.kind === 'param-default-changed');
      expect(defaultChange).toMatchObject({
        oldDefault: null,
        newDefault: 'asc',
      });
    }
  });
});

describe('diffOperations – requestBodyRequired (issue #213)', () => {
  const noBody: Operation = { ...getUser, httpMethod: 'post' };
  const optionalBody: Operation = {
    ...noBody,
    requestBody: { kind: 'model', name: 'UpdateUser' },
    requestBodyRequired: false,
  };
  const requiredBody: Operation = { ...optionalBody, requestBodyRequired: true };

  it('reports optional → required as breaking', () => {
    const changes = diffOperations('Users', [optionalBody], [requiredBody]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'operation-modified',
      requestBodyChanged: false,
      requestBodyRequiredChanged: true,
      classification: 'breaking',
    });
  });

  it('reports required → optional as additive', () => {
    const changes = diffOperations('Users', [requiredBody], [optionalBody]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'operation-modified',
      requestBodyChanged: false,
      requestBodyRequiredChanged: true,
      classification: 'additive',
    });
  });

  it('reports nothing when the flag is unchanged', () => {
    expect(diffOperations('Users', [requiredBody], [requiredBody])).toHaveLength(0);
    expect(diffOperations('Users', [optionalBody], [optionalBody])).toHaveLength(0);
  });

  it('treats an absent flag as optional, as OpenAPI does', () => {
    const unflagged: Operation = { ...optionalBody, requestBodyRequired: undefined };
    expect(diffOperations('Users', [unflagged], [optionalBody])).toHaveLength(0);
    expect(diffOperations('Users', [optionalBody], [unflagged])).toHaveLength(0);

    const changes = diffOperations('Users', [unflagged], [requiredBody]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ requestBodyRequiredChanged: true, classification: 'breaking' });
  });

  it('leaves a body appearing or disappearing to requestBodyChanged', () => {
    const added = diffOperations('Users', [noBody], [requiredBody]);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      requestBodyChanged: true,
      requestBodyRequiredChanged: false,
      classification: 'breaking',
    });

    const removed = diffOperations('Users', [requiredBody], [noBody]);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({
      requestBodyChanged: true,
      requestBodyRequiredChanged: false,
      classification: 'breaking',
    });
  });

  it('reports both when the body type and its flag change together', () => {
    const retyped: Operation = { ...requiredBody, requestBody: { kind: 'model', name: 'CreateUser' } };
    const changes = diffOperations('Users', [optionalBody], [retyped]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      requestBodyChanged: true,
      requestBodyRequiredChanged: true,
      classification: 'breaking',
    });
  });

  it('keeps a required → optional flip additive only while nothing else breaks', () => {
    const relaxedAndRetyped: Operation = { ...optionalBody, requestBody: { kind: 'model', name: 'CreateUser' } };
    const changes = diffOperations('Users', [requiredBody], [relaxedAndRetyped]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      requestBodyChanged: true,
      requestBodyRequiredChanged: true,
      classification: 'breaking',
    });
  });
});

describe('diffOperations response descriptions', () => {
  it('ignores a changed response description, and reports a changed operation description as text alone', () => {
    const old: Operation = {
      ...getUser,
      description: 'Get a user.',
      responseDescription: 'A user.',
      errors: [{ statusCode: 404, description: 'Not found.' }],
    };
    const modified: Operation = {
      ...getUser,
      description: 'Fetch a user.',
      responseDescription: 'The user, with its organization.',
      errors: [{ statusCode: 404, description: 'No user has that id.' }],
    };

    // The descriptions of the responses alone: nothing.
    expect(diffOperations('Users', [old], [{ ...modified, description: old.description }])).toEqual([]);
    // With the operation's own: one additive change that carries its two
    // sides and no word of a response's text.
    const changes = diffOperations('Users', [old], [modified]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'operation-modified',
      operationName: 'getUser',
      descriptionChanged: true,
      oldDescription: 'Get a user.',
      newDescription: 'Fetch a user.',
      errorsChanged: false,
      responseChanged: false,
      classification: 'additive',
    });
    expect(JSON.stringify(changes)).not.toContain('organization');
    expect(JSON.stringify(changes)).not.toContain('No user has that id.');
  });

  it('ignores a response description appearing or disappearing', () => {
    const described: Operation = { ...getUser, responseDescription: 'The user.' };

    expect(diffOperations('Users', [getUser], [described])).toEqual([]);
    expect(diffOperations('Users', [described], [getUser])).toEqual([]);
  });
});

describe('diffOperations — an operation gaining or losing its only 2xx/3xx, which has no body (issue #371)', () => {
  /** The issue's `DELETE /pets` (`deletePets`), as the parser builds it from `responses` or from no `responses` key. */
  const deletePets = (responses?: Record<string, unknown>): Operation[] =>
    extractOperations({
      '/pets': { delete: { operationId: 'deletePets', ...(responses ? { responses } : {}) } },
    } as never).services.flatMap((s) => s.operations);
  const none = deletePets();
  const deleted = deletePets({ '204': { description: 'Deleted' } });
  const notFound = deletePets({ '404': { description: 'Not found' } });
  const redirect = deletePets({ '302': { description: 'Moved' } });
  /** Each change as the issue prints it: kind, operation, every `…Changed` flag set, classification. */
  const report = (from: Operation[], to: Operation[]): string[] =>
    diffOperations('Pets', from, to).map((change) => {
      const flags = Object.entries(change).flatMap(([key, value]) =>
        key.endsWith('Changed') && value === true ? [` ${key}`] : [],
      );
      return `${change.kind} ${'operationName' in change ? change.operationName : ''}${flags.join('')}: ${change.classification}`;
    });

  it('reports it modified and breaking, as before #317, though `response` is `unknown` on both sides', () => {
    // Only `responseStatusCode`, present on one side, tells the documents apart.
    expect([none, deleted, notFound, redirect].map(([op]) => [op.response, op.responseStatusCode])).toEqual([
      [{ kind: 'primitive', type: 'unknown' }, undefined],
      [{ kind: 'primitive', type: 'unknown' }, 204],
      [{ kind: 'primitive', type: 'unknown' }, undefined],
      [{ kind: 'primitive', type: 'unknown' }, 302],
    ]);
    // Used to be `[]` both ways (exit 0).
    expect(report(none, deleted)).toEqual(['operation-modified deletePets responseChanged: breaking']);
    expect(report(deleted, none)).toEqual(['operation-modified deletePets responseChanged: breaking']);
    // Used to be `errorsChanged` alone, additive (exit 1), the removed 204 missing.
    expect(report(deleted, notFound)).toEqual([
      'operation-modified deletePets responseChanged errorsChanged: breaking',
    ]);
    // A lone 3xx is the operation's only success response too.
    expect(report(redirect, none)).toEqual(['operation-modified deletePets responseChanged: breaking']);
  });

  it('leaves a bodiless 2xx that moves to another code to responseStatusCodeChanged, and no 2xx/3xx on either side alone', () => {
    const resetContent = deletePets({ '205': { description: 'Reset' } });
    // Breaking since #407: the lone 204 is no longer declared. Used to be additive.
    expect(report(deleted, resetContent)).toEqual([
      'operation-modified deletePets responseStatusCodeChanged: breaking',
    ]);
    expect(report(none, notFound)).toEqual(['operation-modified deletePets errorsChanged: additive']);
    expect(report(none, none)).toEqual([]);
  });
});

describe('#528 — a required flag on a body carried in requestBodyContents alone', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The issue's `createPet`: a `{ name }` body under one media type, `required` as given, responding `204`. */
  const document = (openapi: string, mediaType: string, required: boolean) => ({
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          requestBody: {
            required,
            content: { [mediaType]: { schema: { type: 'object', properties: { name: { type: 'string' } } } } },
          },
          responses: { '204': { description: 'no content' } },
        },
      },
    },
  });

  async function parseDocument(doc: unknown): Promise<ApiSpec> {
    const dir = mkdtempSync(join(tmpdir(), 'oagen-528-'));
    try {
      writeFileSync(join(dir, 'spec.json'), JSON.stringify(doc));
      return await parseSpec(join(dir, 'spec.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const createPet = (spec: ApiSpec): Operation => spec.services[0]!.operations[0]!;

  /** The issue's three pairs: JSON is read as `requestBody`, the other two are carried in `requestBodyContents` alone. */
  const mediaTypes = [
    ['json', 'application/json', true],
    ['xml', 'application/xml', false],
    ['range', 'application/*+json', false],
  ] as const;

  // The OpenAPI version changes no result of these tests. They run for one version.
  for (const openapi of ['3.1.0']) {
    describe(`OpenAPI ${openapi}`, () => {
      for (const [name, mediaType, readAsRequestBody] of mediaTypes) {
        it(`reports ${name} optional → required as breaking and required → optional as additive, as requestBodyRequiredChanged`, async () => {
          vi.spyOn(console, 'warn').mockImplementation(() => {});
          const optional = await parseDocument(document(openapi, mediaType, false));
          const required = await parseDocument(document(openapi, mediaType, true));
          for (const [spec, flag] of [
            [optional, false],
            [required, true],
          ] as const) {
            expect(createPet(spec).requestBodyRequired).toBe(flag);
            expect(createPet(spec).requestBodyContentTypes).toEqual([mediaType]);
            expect(createPet(spec).requestBody !== undefined).toBe(readAsRequestBody);
          }

          const tightened = diffSpecs(optional, required);
          expect(tightened.changes).toEqual([
            expect.objectContaining({
              kind: 'operation-modified',
              operationName: 'createPet',
              requestBodyChanged: false,
              requestBodyRequiredChanged: true,
              requestBodyEncodingChanged: false,
              requestBodyContentTypesChanged: false,
              classification: 'breaking',
            }),
          ]);
          // One breaking change: `oagen diff` exits 2.
          expect(tightened.summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });

          const relaxed = diffSpecs(required, optional);
          expect(relaxed.changes).toEqual([
            expect.objectContaining({
              kind: 'operation-modified',
              operationName: 'createPet',
              requestBodyChanged: false,
              requestBodyRequiredChanged: true,
              requestBodyEncodingChanged: false,
              requestBodyContentTypesChanged: false,
              classification: 'additive',
            }),
          ]);
          // One additive change: `oagen diff` exits 1.
          expect(relaxed.summary).toMatchObject({ modified: 1, breaking: 0, additive: 1 });

          // An unchanged flag is no change: `oagen diff` exits 0.
          expect(diffSpecs(required, required).changes).toEqual([]);
          expect(diffSpecs(optional, optional).changes).toEqual([]);
        });
      }

      it('compares the flag when one spec carries the body in its contents alone and the other reads it as requestBody', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const xmlOptional = await parseDocument(document(openapi, 'application/xml', false));
        const xmlRequired = await parseDocument(document(openapi, 'application/xml', true));
        const jsonOptional = await parseDocument(document(openapi, 'application/json', false));
        const jsonRequired = await parseDocument(document(openapi, 'application/json', true));
        // The inline JSON body is a `CreatePetRequest` model, reported as `model-added` / `model-removed`
        // beside the operation; only the operation change is read here.
        const operationChanges = (before: ApiSpec, after: ApiSpec) =>
          diffSpecs(before, after).changes.filter((c) => c.kind === 'operation-modified');
        // The flip is set beside what such a pair already reported: the body appearing as
        // `requestBody` (or disappearing), and the media type swap.
        for (const [before, after] of [
          [xmlOptional, jsonRequired],
          [jsonOptional, xmlRequired],
          [xmlRequired, jsonOptional],
          [jsonRequired, xmlOptional],
        ]) {
          expect(operationChanges(before, after)).toEqual([
            expect.objectContaining({
              kind: 'operation-modified',
              requestBodyChanged: true,
              requestBodyRequiredChanged: true,
              requestBodyContentTypesChanged: true,
              classification: 'breaking',
            }),
          ]);
        }
        // The same flag on both sides is no flip, whichever way each side is read.
        for (const [before, after] of [
          [xmlRequired, jsonRequired],
          [jsonOptional, xmlOptional],
        ]) {
          expect(operationChanges(before, after)).toEqual([
            expect.objectContaining({
              kind: 'operation-modified',
              requestBodyChanged: true,
              requestBodyRequiredChanged: false,
            }),
          ]);
        }
      });
    });
  }

  describe('diffOperations', () => {
    const pet: TypeRef = { kind: 'model', name: 'Pet' };
    const noBody: Operation = { ...getUser, httpMethod: 'post' };
    /** `createPet` as the parser builds it for a body under `application/xml` alone: no `requestBody`, the flag kept beside the contents. */
    const carried = (requestBodyRequired?: boolean): Operation => ({
      ...noBody,
      requestBodyContentTypes: ['application/xml'],
      requestBodyContents: [{ contentType: 'application/xml', type: pet }],
      ...(requestBodyRequired !== undefined ? { requestBodyRequired } : {}),
    });
    /** The same body under `application/json`, read as `requestBody`. */
    const read = (requestBodyRequired: boolean): Operation => ({
      ...noBody,
      requestBody: pet,
      requestBodyEncoding: 'json',
      requestBodyContentType: 'application/json',
      requestBodyContentTypes: ['application/json'],
      requestBodyContents: [{ contentType: 'application/json', type: pet }],
      requestBodyRequired,
    });

    it('reports a flip on a body carried in requestBodyContents alone, as on one read as requestBody', () => {
      expect(diffOperations('Pets', [carried(false)], [carried(true)])).toEqual([
        expect.objectContaining({
          kind: 'operation-modified',
          requestBodyChanged: false,
          requestBodyRequiredChanged: true,
          classification: 'breaking',
        }),
      ]);
      expect(diffOperations('Pets', [carried(true)], [carried(false)])).toEqual([
        expect.objectContaining({
          kind: 'operation-modified',
          requestBodyChanged: false,
          requestBodyRequiredChanged: true,
          classification: 'additive',
        }),
      ]);
      expect(diffOperations('Pets', [carried(true)], [carried(true)])).toEqual([]);
      expect(diffOperations('Pets', [carried(false)], [carried(false)])).toEqual([]);
    });

    it('reads an absent flag beside such a body as optional, as beside a requestBody', () => {
      expect(diffOperations('Pets', [carried()], [carried(false)])).toEqual([]);
      expect(diffOperations('Pets', [carried(false)], [carried()])).toEqual([]);
      expect(diffOperations('Pets', [carried()], [carried(true)])).toEqual([
        expect.objectContaining({ requestBodyRequiredChanged: true, classification: 'breaking' }),
      ]);
      expect(diffOperations('Pets', [carried(true)], [carried()])).toEqual([
        expect.objectContaining({ requestBodyRequiredChanged: true, classification: 'additive' }),
      ]);
    });

    it('compares the flag across the two readings, beside the body change', () => {
      expect(diffOperations('Pets', [carried(false)], [read(true)])).toEqual([
        expect.objectContaining({
          requestBodyChanged: true,
          requestBodyRequiredChanged: true,
          classification: 'breaking',
        }),
      ]);
      expect(diffOperations('Pets', [read(true)], [carried(false)])).toEqual([
        expect.objectContaining({
          requestBodyChanged: true,
          requestBodyRequiredChanged: true,
          classification: 'breaking',
        }),
      ]);
      expect(diffOperations('Pets', [carried(true)], [read(true)])).toEqual([
        expect.objectContaining({ requestBodyChanged: true, requestBodyRequiredChanged: false }),
      ]);
    });

    it('leaves a body carried in requestBodyContents alone appearing or disappearing unreported: its flag goes with it', () => {
      // As before this fix: there is no `requestBody` for `requestBodyChanged` to report, and a
      // flag on one side alone is not a flip.
      expect(diffOperations('Pets', [noBody], [carried(true)])).toEqual([]);
      expect(diffOperations('Pets', [carried(true)], [noBody])).toEqual([]);
    });
  });

  describe('#528 review — the media types of such a body are compared, its encoding is not', () => {
    /** `createPet`'s body under the given media types, `required` on both sides. */
    const documentWith = (openapi: string, content: Record<string, unknown>) => ({
      openapi,
      info: { title: 'Pets', version: '1' },
      paths: {
        '/pets': {
          post: {
            operationId: 'createPet',
            requestBody: { required: true, content },
            responses: { '204': { description: 'no content' } },
          },
        },
      },
    });
    const object = { type: 'object', properties: { name: { type: 'string' } } };
    const operationChanges = (before: ApiSpec, after: ApiSpec) =>
      diffSpecs(before, after).changes.filter((c) => c.kind === 'operation-modified');

    // The OpenAPI version changes no result of these tests. They run for one version.
    for (const openapi of ['3.1.0']) {
      it(`reports the media types a body carried in requestBodyContents alone gained or lost, with no encoding (OpenAPI ${openapi})`, async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const xml = await parseDocument(documentWith(openapi, { 'application/xml': { schema: object } }));
        const xmlCsv = await parseDocument(
          documentWith(openapi, { 'application/xml': { schema: object }, 'text/csv': { schema: { type: 'string' } } }),
        );
        // Neither side is read as `requestBody`, and no encoding is read from such a body.
        for (const spec of [xml, xmlCsv]) {
          expect(createPet(spec).requestBody).toBeUndefined();
          expect(createPet(spec).requestBodyEncoding).toBeUndefined();
        }
        expect(createPet(xmlCsv).requestBodyContentTypes).toEqual(['application/xml', 'text/csv']);

        const gained = operationChanges(xml, xmlCsv);
        expect(gained).toEqual([
          expect.objectContaining({
            requestBodyChanged: false,
            requestBodyRequiredChanged: false,
            requestBodyEncodingChanged: false,
            requestBodyContentTypesChanged: true,
            requestBodyContentTypeChange: expect.objectContaining({ added: ['text/csv'], removed: [] }),
            classification: 'additive',
          }),
        ]);
        expect(gained[0]).not.toHaveProperty('oldRequestBodyEncoding');
        expect(gained[0]).not.toHaveProperty('newRequestBodyEncoding');
        expect(operationChanges(xmlCsv, xml)).toEqual([
          expect.objectContaining({
            requestBodyEncodingChanged: false,
            requestBodyContentTypesChanged: true,
            requestBodyContentTypeChange: expect.objectContaining({ added: [], removed: ['text/csv'] }),
            classification: 'breaking',
          }),
        ]);
      });

      it(`compares no encoding across the two readings, though the body read as requestBody carries one (OpenAPI ${openapi})`, async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const xml = await parseDocument(documentWith(openapi, { 'application/xml': { schema: object } }));
        const json = await parseDocument(documentWith(openapi, { 'application/json': { schema: object } }));
        const form = await parseDocument(
          documentWith(openapi, { 'application/x-www-form-urlencoded': { schema: object } }),
        );
        expect(createPet(json).requestBodyEncoding).toBe('json');
        for (const [before, after] of [
          [xml, json],
          [json, xml],
        ]) {
          const [change] = operationChanges(before, after);
          expect(change).toMatchObject({
            requestBodyChanged: true,
            requestBodyEncodingChanged: false,
            requestBodyContentTypesChanged: true,
          });
          expect(change).not.toHaveProperty('oldRequestBodyEncoding');
          expect(change).not.toHaveProperty('newRequestBodyEncoding');
        }
        // While both read the body as `requestBody`, the encoding is compared as before.
        expect(operationChanges(json, form)).toEqual([
          expect.objectContaining({
            requestBodyEncodingChanged: true,
            oldRequestBodyEncoding: 'json',
            newRequestBodyEncoding: 'form-urlencoded',
          }),
        ]);
      });
    }

    it('compares no encoding on a hand-built body carried in requestBodyContents alone, even one that carries an encoding', () => {
      const pet: TypeRef = { kind: 'model', name: 'Pet' };
      const carried = (encoding: Operation['requestBodyEncoding'], ...contentTypes: string[]): Operation => ({
        ...getUser,
        httpMethod: 'post',
        requestBodyRequired: true,
        requestBodyContentTypes: contentTypes,
        requestBodyContents: contentTypes.map((contentType) => ({ contentType, type: pet })),
        ...(encoding ? { requestBodyEncoding: encoding } : {}),
      });
      // A hand-built IR may set `requestBodyEncoding` beside a body with no `requestBody`; the parser never does.
      expect(
        diffOperations('Pets', [carried('text', 'application/xml')], [carried('binary', 'application/xml')]),
      ).toEqual([]);
      expect(
        diffOperations(
          'Pets',
          [carried(undefined, 'application/xml')],
          [carried(undefined, 'application/xml', 'text/csv')],
        ),
      ).toEqual([
        expect.objectContaining({
          requestBodyChanged: false,
          requestBodyEncodingChanged: false,
          requestBodyContentTypesChanged: true,
          requestBodyContentTypeChange: expect.objectContaining({ added: ['text/csv'] }),
          classification: 'additive',
        }),
      ]);
    });
  });
});

describe('#408 — the primary replaced among several 2xx responses', () => {
  /** The issue's `createPet`: each 2xx carries the same `{ id }` JSON body and a header of its own. */
  const body = { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } };
  const ok = { description: 'OK', content: body, headers: { 'X-Pet-Id': { schema: { type: 'string' } } } };
  const accepted = {
    description: 'Accepted',
    content: body,
    headers: { 'X-Queue-Id': { schema: { type: 'string' } } },
  };
  const document = (openapi: string, responses: Record<string, unknown>) => ({
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post: { operationId: 'createPet', responses } } },
  });

  async function parseDocument(doc: unknown): Promise<ApiSpec> {
    const dir = mkdtempSync(join(tmpdir(), 'oagen-408-'));
    try {
      writeFileSync(join(dir, 'spec.json'), JSON.stringify(doc));
      return await parseSpec(join(dir, 'spec.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The one `operation-modified` change of a diff, with its summary; a secondary body's model coming or going is reported beside it. */
  const operationChange = (before: ApiSpec, after: ApiSpec) => {
    const diff = diffSpecs(before, after);
    const changes = diff.changes.filter((c) => c.kind === 'operation-modified');
    expect(changes).toHaveLength(1);
    return { change: changes[0]!, summary: diff.summary };
  };
  /** What a dropped 2xx of the issue's shape reports: its one media type and its header, each under `statusCode`, breaking. */
  const removedAt = (statusCode: number, headerName: string) => ({
    responseContentTypesChanged: true,
    responseContentTypeChanges: [
      {
        statusCode,
        added: [],
        removed: ['application/json'],
        retyped: [],
        reparameterized: [],
        classification: 'breaking',
      },
    ],
    responseHeadersChanged: true,
    responseHeaderChanges: [{ kind: 'header-removed', headerName, statusCode, classification: 'breaking' }],
  });

  // The OpenAPI version changes no result of these tests. They run for one version.
  for (const openapi of ['3.1.0']) {
    describe(`OpenAPI ${openapi}`, () => {
      it("reports the issue's 200 + 202 → 201 + 202 as the 200's body and header removed, breaking, beside the status move", async () => {
        const before = await parseDocument(document(openapi, { '200': ok, '202': accepted }));
        const after = await parseDocument(document(openapi, { '201': ok, '202': accepted }));
        const { change, summary } = operationChange(before, after);
        // Used to be `responseStatusCodeChanged` alone, additive (`oagen diff` exited 1): the two
        // primaries paired by code though the old 200 was no longer declared.
        expect(change).toMatchObject({
          operationName: 'createPet',
          responseChanged: false,
          ...removedAt(200, 'X-Pet-Id'),
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 201,
          classification: 'breaking',
        });
        // The new 201 is a 2xx the new spec adds and the kept 202 is unchanged: nothing else is reported.
        expect(change.responseContentTypeChanges).toHaveLength(1);
        expect(change.responseHeaderChanges).toHaveLength(1);
        // One breaking change: `oagen diff` exits 2, as before #346.
        expect(summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
      });

      it('reports the reverse, 201 + 202 → 200 + 202, the same way under 201', async () => {
        const before = await parseDocument(document(openapi, { '201': ok, '202': accepted }));
        const after = await parseDocument(document(openapi, { '200': ok, '202': accepted }));
        const { change, summary } = operationChange(before, after);
        expect(change).toMatchObject({
          ...removedAt(201, 'X-Pet-Id'),
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 201,
          newResponseStatusCode: 200,
          classification: 'breaking',
        });
        expect(change.responseContentTypeChanges).toHaveLength(1);
        expect(change.responseHeaderChanges).toHaveLength(1);
        expect(summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
      });

      it('still reports the 200 dropped beside a kept 202 as removed under 200, breaking', async () => {
        const before = await parseDocument(document(openapi, { '200': ok, '202': accepted }));
        const after = await parseDocument(document(openapi, { '202': accepted }));
        const { change, summary } = operationChange(before, after);
        // As before this fix: the 202 is the new primary, paired with the old 202 by code.
        expect(change).toMatchObject({
          ...removedAt(200, 'X-Pet-Id'),
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 202,
          classification: 'breaking',
        });
        expect(summary).toMatchObject({ modified: 1, additive: 0 });
        // Adding a 201 beside the kept 202 no longer turns that breaking change into an additive one.
        const replaced = await parseDocument(document(openapi, { '201': ok, '202': accepted }));
        expect(operationChange(before, replaced).change).toMatchObject({
          ...removedAt(200, 'X-Pet-Id'),
          classification: 'breaking',
        });
      });

      it('leaves a lone 200 that became a lone 201 as the status move alone, breaking since #407', async () => {
        const lone200 = await parseDocument(document(openapi, { '200': ok }));
        const lone201 = await parseDocument(document(openapi, { '201': ok }));
        const { change, summary } = operationChange(lone200, lone201);
        // The two lone primaries pair, so nothing is reported under either code; the move itself
        // is breaking since #407 (the 200 is no longer declared). Used to be additive.
        expect(change).toMatchObject({
          responseChanged: false,
          responseContentTypesChanged: false,
          responseContentTypeChanges: [],
          responseHeadersChanged: false,
          responseHeaderChanges: [],
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 201,
          classification: 'breaking',
        });
        expect(summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
        expect(operationChange(lone201, lone200).change).toMatchObject({
          responseHeaderChanges: [],
          responseContentTypeChanges: [],
          responseStatusCodeChanged: true,
          classification: 'breaking',
        });
      });

      it('is no move either when only one side declares several 2xx: the old primary is reported removed', async () => {
        const lone200 = await parseDocument(document(openapi, { '200': ok }));
        const several = await parseDocument(document(openapi, { '201': ok, '202': accepted }));
        // A lone 200 that became a 201 beside a new 202: the 200 is gone, the 201 and 202 are added.
        expect(operationChange(lone200, several).change).toMatchObject({
          ...removedAt(200, 'X-Pet-Id'),
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 201,
          classification: 'breaking',
        });
        // A 201 beside a 202 that became a lone 200: both old codes are gone, each reported under its own.
        const { change } = operationChange(several, lone200);
        expect(change).toMatchObject({
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 201,
          newResponseStatusCode: 200,
          classification: 'breaking',
        });
        expect(change.responseContentTypeChanges).toMatchObject([
          { statusCode: 201, removed: ['application/json'], classification: 'breaking' },
          { statusCode: 202, removed: ['application/json'], classification: 'breaking' },
        ]);
        expect(change.responseHeaderChanges).toEqual([
          { kind: 'header-removed', headerName: 'X-Pet-Id', statusCode: 201, classification: 'breaking' },
          { kind: 'header-removed', headerName: 'X-Queue-Id', statusCode: 202, classification: 'breaking' },
        ]);
      });

      it('reports nothing for an unchanged operation, nor for a 202 added beside a kept 200', async () => {
        const before = await parseDocument(document(openapi, { '200': ok, '202': accepted }));
        expect(diffSpecs(before, before).changes).toEqual([]);
        // The 200 stays the primary and pairs by code; the 202 the new spec adds is no header or
        // media-type change (#346), so the operation is not modified at all (its body's model is
        // reported beside it as `model-added`).
        const lone200 = await parseDocument(document(openapi, { '200': ok }));
        expect(diffSpecs(lone200, before).changes.filter((c) => c.kind === 'operation-modified')).toEqual([]);
      });
    });
  }

  describe('diffOperations', () => {
    const pet: TypeRef = { kind: 'model', name: 'Pet' };
    const problem: TypeRef = { kind: 'model', name: 'Problem' };
    const string: TypeRef = { kind: 'primitive', type: 'string' };
    const unknown: TypeRef = { kind: 'primitive', type: 'unknown' };
    const header = (name: string): ResponseHeader => ({ name, type: string, required: false });
    const json: ResponseContent[] = [{ contentType: 'application/json', type: pet }];
    /** A 2xx entry as the parser builds one: a `Pet` JSON body under `statusCode`, carrying one header. */
    const entry = (statusCode: number, headerName: string): SuccessResponse => ({
      statusCode,
      type: pet,
      contentTypes: ['application/json'],
      contents: json,
      headers: [header(headerName)],
    });
    /** `createPet` whose primary is `primary` — a `Pet` JSON body carrying `X-Pet-Id` — beside `others`. */
    const createPet = (primary: number, others: SuccessResponse[] = [], over: Partial<Operation> = {}): Operation => ({
      name: 'createPet',
      httpMethod: 'post',
      path: '/pets',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: pet,
      responseStatusCode: primary,
      responseContentTypes: ['application/json'],
      responseContents: json,
      responseHeaders: [header('X-Pet-Id')],
      successResponses: [entry(primary, 'X-Pet-Id'), ...others],
      errors: [],
      injectIdempotencyKey: false,
      ...over,
    });
    const modified = (oldOp: Operation, newOp: Operation) => {
      const changes = diffOperations('Pets', [oldOp], [newOp]);
      expect(changes).toHaveLength(1);
      const [change] = changes;
      if (change?.kind !== 'operation-modified') throw new Error(`expected operation-modified, got ${change?.kind}`);
      return change;
    };

    it('counts a 3xx beside the primary: 200 + 302 → 201 + 302 is the 200 removed, not a move', () => {
      const redirect: SuccessResponse = { statusCode: 302, type: unknown, headers: [header('Location')] };
      const change = modified(createPet(200, [redirect]), createPet(201, [redirect]));
      expect(change.responseContentTypeChanges).toMatchObject([
        { statusCode: 200, removed: ['application/json'], classification: 'breaking' },
      ]);
      expect(change.responseHeaderChanges).toEqual([
        { kind: 'header-removed', headerName: 'X-Pet-Id', statusCode: 200, classification: 'breaking' },
      ]);
      expect(change).toMatchObject({
        responseStatusCodeChanged: true,
        oldResponseStatusCode: 200,
        newResponseStatusCode: 201,
        classification: 'breaking',
      });
    });

    it('counts neither errors nor fallbacks: a lone 200 beside a 404 and a default that became a 201 still moved', () => {
      const beside: Partial<Operation> = {
        errors: [{ statusCode: 404, type: problem }],
        defaultResponse: { type: problem },
      };
      const change = modified(createPet(200, [], beside), createPet(201, [], beside));
      expect(change.responseContentTypeChanges).toEqual([]);
      expect(change.responseHeaderChanges).toEqual([]);
      // Breaking since #407: the 404 and the default do not declare the 200 either. Used to be additive.
      expect(change).toMatchObject({
        errorsChanged: false,
        fallbackResponsesChanged: false,
        responseStatusCodeChanged: true,
        oldResponseStatusCode: 200,
        newResponseStatusCode: 201,
        classification: 'breaking',
      });
    });

    it('reports a primary of several that moved to a code both sides declare as before: it pairs by that code', () => {
      // 200 + 202 → 202 + 203, the 202 now the primary: the old 200 is gone, the 203 is added.
      const change = modified(createPet(200, [entry(202, 'X-Queue-Id')]), createPet(202, [entry(203, 'X-Later')]));
      expect(change.responseContentTypeChanges).toMatchObject([
        { statusCode: 200, removed: ['application/json'], classification: 'breaking' },
      ]);
      expect(change.responseHeaderChanges).toEqual([
        { kind: 'header-added', headerName: 'X-Pet-Id', statusCode: 202, classification: 'additive' },
        { kind: 'header-removed', headerName: 'X-Queue-Id', statusCode: 202, classification: 'breaking' },
        { kind: 'header-removed', headerName: 'X-Pet-Id', statusCode: 200, classification: 'breaking' },
      ]);
      expect(change).toMatchObject({ responseStatusCodeChanged: true, classification: 'breaking' });
    });
  });
});

describe('#407 — a moved success status code is breaking unless the old code is still declared', () => {
  /** The issue's `createPet`: each 2xx carries the same inline `{ id }` JSON body; each 3xx a `Location` header. */
  const body = { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } };
  const ok = { description: 'OK', content: body };
  const created = { description: 'Created', content: body };
  const accepted = { description: 'Accepted', content: body };
  const noContent = { description: 'No content' };
  const location = { Location: { schema: { type: 'string' } } };
  const found = { description: 'Found', headers: location };
  const movedPermanently = { description: 'Moved permanently', headers: location };
  const document = (openapi: string, responses: Record<string, unknown>) => ({
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post: { operationId: 'createPet', responses } } },
  });

  async function parseDocument(doc: unknown): Promise<ApiSpec> {
    const dir = mkdtempSync(join(tmpdir(), 'oagen-407-'));
    try {
      writeFileSync(join(dir, 'spec.json'), JSON.stringify(doc));
      return await parseSpec(join(dir, 'spec.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The one `operation-modified` change of a diff, with its summary and every change's kind and classification, sorted. */
  const operationChange = (before: ApiSpec, after: ApiSpec) => {
    const diff = diffSpecs(before, after);
    const changes = diff.changes.filter((c) => c.kind === 'operation-modified');
    expect(changes).toHaveLength(1);
    const kinds = diff.changes.map((c) => `${c.kind}: ${c.classification}`).sort();
    return { change: changes[0]!, summary: diff.summary, kinds };
  };
  /** The exit code `oagen diff` picks from a summary (`diffCommand`): 2 breaking, 1 additive, 0 nothing. */
  const exitCode = (summary: { breaking: number; modified: number; removed: number; added: number }): number =>
    summary.breaking > 0 ? 2 : summary.modified > 0 || summary.removed > 0 || summary.added > 0 ? 1 : 0;
  /** What a lone move reports: the flag with its two codes, nothing under either code. */
  const loneMove = (oldResponseStatusCode: number, newResponseStatusCode: number) => ({
    responseContentTypesChanged: false,
    responseContentTypeChanges: [],
    responseHeadersChanged: false,
    responseHeaderChanges: [],
    responseStatusCodeChanged: true,
    oldResponseStatusCode,
    newResponseStatusCode,
  });

  // The OpenAPI version changes no result of these tests. They run for one version.
  for (const openapi of ['3.1.0']) {
    describe(`OpenAPI ${openapi}`, () => {
      it("reports the issue's lone 200 → lone 201 as breaking, both ways: the old code is no longer declared", async () => {
        const lone200 = await parseDocument(document(openapi, { '200': ok }));
        const lone201 = await parseDocument(document(openapi, { '201': created }));
        // Used to be additive (`oagen diff` exited 1): the flag sat out of the classification.
        const { change, summary } = operationChange(lone200, lone201);
        expect(change).toMatchObject({
          operationName: 'createPet',
          responseChanged: false,
          ...loneMove(200, 201),
          classification: 'breaking',
        });
        expect(summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
        expect(exitCode(summary)).toBe(2);
        const reverse = operationChange(lone201, lone200);
        expect(reverse.change).toMatchObject({ ...loneMove(201, 200), classification: 'breaking' });
        expect(reverse.summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
        expect(exitCode(reverse.summary)).toBe(2);
      });

      it("reports the issue's lone 302 → lone 301 as breaking, both ways: the redirect moved between temporary and permanent", async () => {
        const lone302 = await parseDocument(document(openapi, { '302': found }));
        const lone301 = await parseDocument(document(openapi, { '301': movedPermanently }));
        expect([lone302, lone301].map((spec) => spec.services[0]?.operations[0]?.responseStatusCode)).toEqual([
          302, 301,
        ]);
        // `response` is `unknown` on both sides and both carry a code, so the body is no change; the
        // `Location` header pairs over the move. Used to be additive (exit 1).
        const { change, summary } = operationChange(lone302, lone301);
        expect(change).toMatchObject({ responseChanged: false, ...loneMove(302, 301), classification: 'breaking' });
        expect(summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
        expect(exitCode(summary)).toBe(2);
        const reverse = operationChange(lone301, lone302);
        expect(reverse.change).toMatchObject({ ...loneMove(301, 302), classification: 'breaking' });
        expect(reverse.summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
      });

      it('reports a lone 200 that became a lone 204 as breaking: the body is gone, and so is the code', async () => {
        const lone200 = await parseDocument(document(openapi, { '200': ok }));
        const lone204 = await parseDocument(document(openapi, { '204': noContent }));
        const { change, summary } = operationChange(lone200, lone204);
        // Breaking twice over: `responseChanged` for the body (as before #407) and the move itself.
        expect(change).toMatchObject({
          responseChanged: true,
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 204,
          classification: 'breaking',
        });
        expect(summary).toMatchObject({ modified: 1, additive: 0 });
        expect(exitCode(summary)).toBe(2);
        const reverse = operationChange(lone204, lone200);
        expect(reverse.change).toMatchObject({
          responseChanged: true,
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 204,
          newResponseStatusCode: 200,
          classification: 'breaking',
        });
        expect(exitCode(reverse.summary)).toBe(2);
      });

      it("reports the issue's 200 + 201 → lone 201 as the 200 removed (#583) and the move breaking: one breaking change", async () => {
        const both = await parseDocument(document(openapi, { '200': ok, '201': created }));
        const lone201 = await parseDocument(document(openapi, { '201': created }));
        const { change, summary, kinds } = operationChange(both, lone201);
        expect(change).toMatchObject({
          responseChanged: false,
          responseContentTypesChanged: true,
          responseContentTypeChanges: [
            {
              statusCode: 200,
              added: [],
              removed: ['application/json'],
              retyped: [],
              reparameterized: [],
              classification: 'breaking',
            },
          ],
          responseHeaderChanges: [],
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 201,
          classification: 'breaking',
        });
        // The flag and the removal are one change, counted once; the 201's body model, named apart
        // from the primary's while the 200 was beside it, is reported removed beside it.
        expect(kinds).toEqual(['model-removed: breaking', 'operation-modified: breaking']);
        expect(summary).toMatchObject({ modified: 1, removed: 1, breaking: 2, additive: 0 });
        expect(exitCode(summary)).toBe(2);
      });

      it('keeps a 200 added beside a lone 201 additive: the primary moves to the 200, but the 201 is still declared', async () => {
        const lone201 = await parseDocument(document(openapi, { '201': created }));
        const both = await parseDocument(document(openapi, { '200': ok, '201': created }));
        const { change, summary, kinds } = operationChange(lone201, both);
        expect(change).toMatchObject({
          responseChanged: false,
          ...loneMove(201, 200),
          classification: 'additive',
        });
        // The 201's body model, named apart from the primary's once the 200 is beside it, is added beside it.
        expect(kinds).toEqual(['model-added: additive', 'operation-modified: additive']);
        expect(summary).toMatchObject({ modified: 1, added: 1, breaking: 0, additive: 2 });
        expect(exitCode(summary)).toBe(1);
      });

      it('keeps the move additive when a 201 becomes the primary beside a 200 whose body is no longer typed: the 200 is still declared, its body is what breaks', async () => {
        const both = await parseDocument(document(openapi, { '200': ok, '201': created }));
        const bodiless = await parseDocument(document(openapi, { '200': { description: 'OK' }, '201': created }));
        const schemaless = await parseDocument(
          document(openapi, { '200': { description: 'OK', content: { 'application/json': {} } }, '201': created }),
        );
        expect([both, bodiless, schemaless].map((spec) => spec.services[0]?.operations[0]?.responseStatusCode)).toEqual(
          [200, 201, 201],
        );
        // The 200 pairs by code and its body is reported under it, breaking; the flag is beside it.
        const removed = operationChange(both, bodiless);
        expect(removed.change).toMatchObject({
          responseContentTypeChanges: [{ statusCode: 200, removed: ['application/json'], classification: 'breaking' }],
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 201,
          classification: 'breaking',
        });
        expect(operationChange(both, schemaless).change).toMatchObject({
          responseContentTypeChanges: [{ statusCode: 200, retyped: ['application/json'], classification: 'breaking' }],
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 201,
          classification: 'breaking',
        });
        // The reverse edit, the 200 regaining its body beside the kept 201, is additive throughout: the
        // 201 is still declared, so the move alone does not make it breaking (exit 1).
        const regained = operationChange(bodiless, both);
        expect(regained.change).toMatchObject({
          responseContentTypeChanges: [{ statusCode: 200, added: ['application/json'], classification: 'additive' }],
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 201,
          newResponseStatusCode: 200,
          classification: 'additive',
        });
        expect(regained.summary).toMatchObject({ breaking: 0 });
        expect(exitCode(regained.summary)).toBe(1);
      });

      it("reports #408's 200 + 202 → 201 + 202 as before, the 200 removed under its code, breaking", async () => {
        const before = await parseDocument(document(openapi, { '200': ok, '202': accepted }));
        const after = await parseDocument(document(openapi, { '201': created, '202': accepted }));
        const { change, summary } = operationChange(before, after);
        expect(change).toMatchObject({
          responseContentTypeChanges: [{ statusCode: 200, removed: ['application/json'], classification: 'breaking' }],
          responseStatusCodeChanged: true,
          oldResponseStatusCode: 200,
          newResponseStatusCode: 201,
          classification: 'breaking',
        });
        expect(summary).toMatchObject({ modified: 1, breaking: 1, additive: 0 });
        expect(exitCode(summary)).toBe(2);
      });

      it('reports nothing for an unchanged operation, nor for a 202 added beside a kept 200', async () => {
        const lone200 = await parseDocument(document(openapi, { '200': ok }));
        const withAccepted = await parseDocument(document(openapi, { '200': ok, '202': accepted }));
        expect(diffSpecs(lone200, lone200).changes).toEqual([]);
        expect(exitCode(diffSpecs(lone200, lone200).summary)).toBe(0);
        // The 200 stays the primary, so the code did not move; the 202 is a 2xx the new spec adds.
        expect(diffSpecs(lone200, withAccepted).changes.filter((c) => c.kind === 'operation-modified')).toEqual([]);
      });
    });
  }

  describe('diffOperations', () => {
    const pet: TypeRef = { kind: 'model', name: 'Pet' };
    const unknown: TypeRef = { kind: 'primitive', type: 'unknown' };
    const string: TypeRef = { kind: 'primitive', type: 'string' };
    /** A 2xx entry carrying a `Pet` body and nothing else, so only the move is reported when its code goes. */
    const entry = (statusCode: number): SuccessResponse => ({ statusCode, type: pet });
    /** `createPet` answering `primary` with a `Pet`, beside `others` (set as the parser sets `successResponses`). */
    const createPet = (primary: number, others?: number[], over: Partial<Operation> = {}): Operation => ({
      name: 'createPet',
      httpMethod: 'post',
      path: '/pets',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: pet,
      responseStatusCode: primary,
      ...(others ? { successResponses: [entry(primary), ...others.map(entry)] } : {}),
      errors: [],
      injectIdempotencyKey: false,
      ...over,
    });
    const modified = (oldOp: Operation, newOp: Operation) => {
      const changes = diffOperations('Pets', [oldOp], [newOp]);
      expect(changes).toHaveLength(1);
      const [change] = changes;
      if (change?.kind !== 'operation-modified') throw new Error(`expected operation-modified, got ${change?.kind}`);
      return change;
    };
    /** Every `…Changed` flag set on a change, so a test can say the move is all there is. */
    const flagsOf = (change: object): string[] =>
      Object.entries(change).flatMap(([key, value]) => (key.endsWith('Changed') && value === true ? [key] : []));

    it('classifies a move with no successResponses as breaking: the old code is not declared', () => {
      for (const [before, after] of [
        [200, 201],
        [201, 200],
        [200, 204],
      ]) {
        const change = modified(createPet(before!), createPet(after!));
        expect(flagsOf(change)).toEqual(['responseStatusCodeChanged']);
        expect(change).toMatchObject({
          oldResponseStatusCode: before,
          newResponseStatusCode: after,
          classification: 'breaking',
        });
      }
    });

    it('classifies a move whose successResponses still carry the old code as additive', () => {
      // A 200 added beside a lone 201: the 200 is the primary, the 201 still declared.
      const change = modified(createPet(201), createPet(200, [201]));
      expect(flagsOf(change)).toEqual(['responseStatusCodeChanged']);
      expect(change).toMatchObject({
        oldResponseStatusCode: 201,
        newResponseStatusCode: 200,
        classification: 'additive',
      });
      // The same with several on both sides: 200 + 201 → 201 + 200 declares the 200 still.
      expect(modified(createPet(200, [201]), createPet(201, [200]))).toMatchObject({
        oldResponseStatusCode: 200,
        newResponseStatusCode: 201,
        classification: 'additive',
      });
      // A 201 that became the primary beside a 200 whose body is no longer typed: the 200 is still
      // declared, so the move alone is additive; with nothing under the 200 to compare, it is all there is.
      const untyped200: SuccessResponse = { statusCode: 200, type: unknown };
      const regressed = modified(
        createPet(200, [201]),
        createPet(201, undefined, { successResponses: [entry(201), untyped200] }),
      );
      expect(flagsOf(regressed)).toEqual(['responseStatusCodeChanged']);
      expect(regressed).toMatchObject({
        oldResponseStatusCode: 200,
        newResponseStatusCode: 201,
        classification: 'additive',
      });
    });

    it('classifies a move whose successResponses no longer carry the old code as breaking, the flag alone', () => {
      // 200 + 202 → 201 + 202 with nothing under the 200 to report removed: the move is all there is.
      const change = modified(createPet(200, [202]), createPet(201, [202]));
      expect(flagsOf(change)).toEqual(['responseStatusCodeChanged']);
      expect(change.responseContentTypeChanges).toEqual([]);
      expect(change.responseHeaderChanges).toEqual([]);
      expect(change).toMatchObject({
        oldResponseStatusCode: 200,
        newResponseStatusCode: 201,
        classification: 'breaking',
      });
      // 200 + 201 → lone 201: the 201 is the new primary, the 200 is gone.
      expect(modified(createPet(200, [201]), createPet(201))).toMatchObject({
        oldResponseStatusCode: 200,
        newResponseStatusCode: 201,
        classification: 'breaking',
      });
    });

    it('counts neither errors nor fallbacks as declaring the old code: a 2XX range beside the new 201 does not keep the 200', () => {
      const problem: TypeRef = { kind: 'model', name: 'Problem' };
      const beside: Partial<Operation> = {
        errors: [{ statusCode: 404, type: problem }],
        defaultResponse: { type: problem },
        rangeResponses: [{ range: '2XX', type: pet }],
      };
      const change = modified(createPet(200, undefined, beside), createPet(201, undefined, beside));
      expect(flagsOf(change)).toEqual(['responseStatusCodeChanged']);
      expect(change).toMatchObject({
        oldResponseStatusCode: 200,
        newResponseStatusCode: 201,
        classification: 'breaking',
      });
    });

    it('classifies a bodiless redirect that moved as breaking, with its Location header paired over the move', () => {
      const redirect = (statusCode: number): Operation =>
        createPet(statusCode, undefined, {
          response: unknown,
          responseHeaders: [{ name: 'Location', type: string, required: true }],
        });
      const change = modified(redirect(302), redirect(301));
      expect(flagsOf(change)).toEqual(['responseStatusCodeChanged']);
      expect(change.responseHeaderChanges).toEqual([]);
      expect(change).toMatchObject({
        oldResponseStatusCode: 302,
        newResponseStatusCode: 301,
        classification: 'breaking',
      });
      expect(modified(redirect(307), redirect(308))).toMatchObject({ classification: 'breaking' });
    });

    it('reports no move for an unchanged operation, nor for a 202 added beside a kept 200', () => {
      expect(diffOperations('Pets', [createPet(200)], [createPet(200)])).toEqual([]);
      expect(diffOperations('Pets', [createPet(200, [202])], [createPet(200, [202])])).toEqual([]);
      // The 200 stays the primary: no flag, so the operation is not modified at all.
      expect(diffOperations('Pets', [createPet(200)], [createPet(200, [202])])).toEqual([]);
    });
  });
});
