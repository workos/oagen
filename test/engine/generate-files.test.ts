import { describe, expect, it } from 'vitest';
import {
  aggregateSurfaceServices,
  buildEmitterContext,
  collectReferencedNames,
} from '../../src/engine/generate-files.js';
import { canonicalServiceKey } from '../../src/engine/scoped-services.js';
import type { ApiSpec, Model, Service } from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

describe('collectReferencedNames — response content types', () => {
  it('reaches models and enums referenced only by a secondary media type, on success and error entries', () => {
    const thing = { kind: 'model' as const, name: 'Thing' };
    const services: Service[] = [
      {
        name: 'Things',
        operations: [
          {
            name: 'getThing',
            httpMethod: 'get',
            path: '/things/{id}',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: thing,
            responseContentTypes: ['application/json', 'application/vnd.api+json', 'application/vnd.mode+json'],
            responseContents: [
              { contentType: 'application/json', type: thing },
              { contentType: 'application/vnd.api+json', type: { kind: 'model', name: 'ThingDocument' } },
              { contentType: 'application/vnd.mode+json', type: { kind: 'enum', name: 'ThingMode' } },
            ],
            errors: [
              {
                statusCode: 500,
                contentTypes: ['application/problem+json'],
                contents: [{ contentType: 'application/problem+json', type: { kind: 'model', name: 'Problem' } }],
              },
            ],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const models: Model[] = [
      { name: 'Thing', fields: [] },
      {
        name: 'ThingDocument',
        fields: [{ name: 'links', type: { kind: 'model', name: 'ThingLinks' }, required: false }],
      },
      { name: 'ThingLinks', fields: [] },
      { name: 'Problem', fields: [] },
      { name: 'Unrelated', fields: [] },
    ];

    const referenced = collectReferencedNames(services, models);

    // A model reached only through a secondary media type is emitted like a body model.
    expect(referenced.models.has('ThingDocument')).toBe(true);
    // Chased transitively through the content model's own fields.
    expect(referenced.models.has('ThingLinks')).toBe(true);
    expect(referenced.models.has('Problem')).toBe(true);
    expect(referenced.enums.has('ThingMode')).toBe(true);
    expect(referenced.models.has('Unrelated')).toBe(false);
  });
});

describe('collectReferencedNames — request body content types', () => {
  it('reaches models and enums referenced only by a secondary request media type', () => {
    const body = { kind: 'model' as const, name: 'ThingInput' };
    const services: Service[] = [
      {
        name: 'Things',
        operations: [
          {
            name: 'createThing',
            httpMethod: 'post',
            path: '/things',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            requestBody: body,
            requestBodyEncoding: 'json',
            requestBodyContentType: 'application/json',
            requestBodyContentTypes: ['application/json', 'application/xml', 'application/vnd.mode+json'],
            requestBodyContents: [
              { contentType: 'application/json', type: body },
              { contentType: 'application/xml', type: { kind: 'model', name: 'ThingXml' } },
              { contentType: 'application/vnd.mode+json', type: { kind: 'enum', name: 'ThingMode' } },
            ],
            response: { kind: 'primitive', type: 'unknown' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const models: Model[] = [
      { name: 'ThingInput', fields: [] },
      {
        name: 'ThingXml',
        fields: [{ name: 'links', type: { kind: 'model', name: 'ThingXmlLinks' }, required: false }],
      },
      { name: 'ThingXmlLinks', fields: [] },
      { name: 'Unrelated', fields: [] },
    ];

    const referenced = collectReferencedNames(services, models);

    // A model reached only through a secondary request media type is emitted like the body model.
    expect(referenced.models.has('ThingInput')).toBe(true);
    expect(referenced.models.has('ThingXml')).toBe(true);
    // Chased transitively through the content model's own fields.
    expect(referenced.models.has('ThingXmlLinks')).toBe(true);
    expect(referenced.enums.has('ThingMode')).toBe(true);
    expect(referenced.models.has('Unrelated')).toBe(false);
  });
});

describe('collectReferencedNames', () => {
  it('preserves discriminated models even when they are not directly referenced by operations', () => {
    const services: Service[] = [
      {
        name: 'Events',
        operations: [
          {
            name: 'listEvents',
            httpMethod: 'get',
            path: '/events',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'array', items: { kind: 'model', name: 'EventSchema' } },
            errors: [],
            injectIdempotencyKey: false,
            pagination: undefined,
          },
        ],
      },
    ];

    const models: Model[] = [
      {
        name: 'EventSchema',
        fields: [
          { name: 'event', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'data', type: { kind: 'map', valueType: { kind: 'primitive', type: 'unknown' } }, required: true },
        ],
      },
      {
        name: 'SessionCreated',
        fields: [
          { name: 'event', type: { kind: 'literal', value: 'session.created' }, required: true },
          { name: 'data', type: { kind: 'model', name: 'SessionCreatedData' }, required: true },
        ],
      },
      {
        name: 'SessionCreatedData',
        fields: [
          { name: 'object', type: { kind: 'literal', value: 'session' }, required: true },
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
    ];

    const referenced = collectReferencedNames(services, models);

    expect(referenced.models.has('EventSchema')).toBe(true);
    expect(referenced.models.has('SessionCreated')).toBe(true);
    expect(referenced.models.has('SessionCreatedData')).toBe(true);
  });
});

describe('buildEmitterContext scopedModelNames (selected-only, minimal scope)', () => {
  const opTo = (name: string, path: string, model: string) => ({
    name,
    httpMethod: 'get' as const,
    path,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'model' as const, name: model },
    errors: [],
    injectIdempotencyKey: false,
  });
  const spec: ApiSpec = {
    name: 'T',
    version: '1.0.0',
    baseUrl: '',
    services: [
      svc('Pipes', [opTo('getPipe', '/pipes', 'PipeModel')]),
      svc('Radar', [opTo('assess', '/radar', 'RadarModel')]),
    ],
    models: [
      { name: 'PipeModel', fields: [] },
      { name: 'RadarModel', fields: [] },
    ],
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  const build = (present: Set<string>) =>
    buildEmitterContext(spec, {
      namespace: 'workos',
      outputDir: '/tmp/x',
      scopedServices: new Set(['Pipes']),
      presentServiceKeys: present,
    });

  it('scopes models to the SELECTED service only — an on-disk (present) service’s models are left untouched', () => {
    const ctx = build(new Set([canonicalServiceKey('Radar')]));
    expect(ctx.scopedModelNames?.has('PipeModel')).toBe(true); // selected → regenerated
    // Minimal scope: Radar is present on disk but NOT selected, so its model
    // file is left byte-for-byte alone (the emitters correspondingly skip its
    // fixtures + the wholesale round-trip test in a scoped run). This is the
    // deliberate revert of the surface-wide "expand" behaviour.
    expect(ctx.scopedModelNames?.has('RadarModel')).toBe(false); // present but not selected
  });

  it('a never-generated service’s models stay excluded regardless (not selected, not present)', () => {
    const ctx = build(new Set());
    expect(ctx.scopedModelNames?.has('PipeModel')).toBe(true);
    expect(ctx.scopedModelNames?.has('RadarModel')).toBe(false);
  });

  it('scopes reachability to the selected OPERATIONS, not the whole source service (per-op mountOn)', () => {
    // One source service whose two operations mount to different targets via
    // per-op hints. Scoping to one target must pull in ONLY that operation's
    // models — not the sibling operation's (mounted elsewhere).
    const split: ApiSpec = {
      name: 'T',
      version: '1.0.0',
      baseUrl: '',
      services: [svc('Multi', [opTo('a', '/alpha', 'AlphaModel'), opTo('b', '/beta', 'BetaModel')])],
      models: [
        { name: 'AlphaModel', fields: [] },
        { name: 'BetaModel', fields: [] },
      ],
      enums: [],
      sdk: defaultSdkBehavior(),
    };
    const ctx = buildEmitterContext(split, {
      namespace: 'workos',
      outputDir: '/tmp/x',
      scopedServices: new Set(['Alpha']),
      operationHints: { 'GET /alpha': { mountOn: 'Alpha' }, 'GET /beta': { mountOn: 'Beta' } },
    });
    expect(ctx.scopedModelNames?.has('AlphaModel')).toBe(true); // selected op's model
    expect(ctx.scopedModelNames?.has('BetaModel')).toBe(false); // sibling op mounts to Beta — excluded
    // Aggregate model generation must also see a selected operation when
    // the first operation of the same source service mounts elsewhere.
    const second = { ...ctx, scopedServices: new Set(['Beta']) };
    const surface = aggregateSurfaceServices(split, second);
    expect(surface.flatMap((service) => service.operations.map((op) => op.path))).toEqual(['/beta']);
    expect(
      aggregateSurfaceServices(split, { ...second, presentServiceKeys: new Set([canonicalServiceKey('Alpha')]) }),
    ).toEqual(split.services);
  });
});

function svc(name: string, operations: Service['operations']): Service {
  return { name, operations };
}

describe('collectReferencedNames — pagination envelope fields', () => {
  it('reaches models and enums referenced only by a list envelope companion', () => {
    const services: Service[] = [
      {
        name: 'Customers',
        operations: [
          {
            name: 'listCustomers',
            httpMethod: 'get',
            path: '/customers',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'array', items: { kind: 'model', name: 'Customer' } },
            errors: [],
            injectIdempotencyKey: false,
            pagination: {
              strategy: 'offset',
              param: 'page',
              limitParam: 'limit',
              dataPath: 'customers',
              itemType: { kind: 'model', name: 'Customer' },
              envelopeFields: [
                { name: 'pagination', type: { kind: 'model', name: 'Pagination' }, required: true },
                { name: 'sort', type: { kind: 'enum', name: 'SortOrder' }, required: false },
              ],
            },
          },
        ],
      },
    ];
    const models: Model[] = [
      { name: 'Customer', fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }] },
      {
        name: 'Pagination',
        fields: [{ name: 'links', type: { kind: 'model', name: 'PaginationLinks' }, required: false }],
      },
      {
        name: 'PaginationLinks',
        fields: [{ name: 'next', type: { kind: 'primitive', type: 'string' }, required: false }],
      },
      { name: 'Unrelated', fields: [] },
    ];

    const referenced = collectReferencedNames(services, models);

    expect(referenced.models.has('Pagination')).toBe(true);
    // Chased transitively through the companion's own fields.
    expect(referenced.models.has('PaginationLinks')).toBe(true);
    expect(referenced.enums.has('SortOrder')).toBe(true);
    expect(referenced.models.has('Unrelated')).toBe(false);
  });
});

describe('collectReferencedNames — response headers', () => {
  it('reaches models and enums referenced only by a response header', () => {
    const services: Service[] = [
      {
        name: 'Documents',
        operations: [
          {
            name: 'downloadDocument',
            httpMethod: 'get',
            path: '/documents/{id}/download',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'primitive', type: 'string', format: 'binary' },
            responseHeaders: [
              { name: 'X-Meta', type: { kind: 'model', name: 'DownloadMeta' }, required: false },
              { name: 'X-Policy', type: { kind: 'enum', name: 'RateLimitPolicy' }, required: false },
            ],
            errors: [
              {
                statusCode: 429,
                headers: [{ name: 'X-Throttle', type: { kind: 'model', name: 'ThrottleInfo' }, required: false }],
              },
            ],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const models: Model[] = [
      {
        name: 'DownloadMeta',
        fields: [{ name: 'origin', type: { kind: 'model', name: 'Origin' }, required: false }],
      },
      { name: 'Origin', fields: [] },
      { name: 'ThrottleInfo', fields: [] },
      { name: 'Unrelated', fields: [] },
    ];

    const referenced = collectReferencedNames(services, models);

    // A model reached only through a header is emitted like a body model.
    expect(referenced.models.has('DownloadMeta')).toBe(true);
    // Chased transitively through the header model's own fields.
    expect(referenced.models.has('Origin')).toBe(true);
    expect(referenced.models.has('ThrottleInfo')).toBe(true);
    expect(referenced.enums.has('RateLimitPolicy')).toBe(true);
    expect(referenced.models.has('Unrelated')).toBe(false);
  });

  it('reaches models and enums referenced only by a default or range response', () => {
    const services: Service[] = [
      {
        name: 'Documents',
        operations: [
          {
            name: 'getDocument',
            httpMethod: 'get',
            path: '/documents/{id}',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'primitive', type: 'string' },
            errors: [],
            defaultResponse: {
              type: { kind: 'model', name: 'ApiError' },
              headers: [{ name: 'X-Policy', type: { kind: 'enum', name: 'RateLimitPolicy' }, required: false }],
            },
            rangeResponses: [
              { range: '5XX', type: { kind: 'array', items: { kind: 'model', name: 'Outage' } } },
              {
                range: '4XX',
                headers: [{ name: 'X-Meta', type: { kind: 'model', name: 'RejectionMeta' }, required: false }],
              },
            ],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const models: Model[] = [
      {
        name: 'ApiError',
        fields: [{ name: 'cause', type: { kind: 'model', name: 'ErrorCause' }, required: false }],
      },
      { name: 'ErrorCause', fields: [] },
      { name: 'Outage', fields: [] },
      { name: 'RejectionMeta', fields: [] },
      { name: 'Unrelated', fields: [] },
    ];

    const referenced = collectReferencedNames(services, models);

    expect(referenced.models.has('ApiError')).toBe(true);
    // Chased transitively through the fallback body's own fields.
    expect(referenced.models.has('ErrorCause')).toBe(true);
    expect(referenced.models.has('Outage')).toBe(true);
    expect(referenced.models.has('RejectionMeta')).toBe(true);
    expect(referenced.enums.has('RateLimitPolicy')).toBe(true);
    expect(referenced.models.has('Unrelated')).toBe(false);
  });
});
