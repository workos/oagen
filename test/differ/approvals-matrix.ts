import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';
import type {
  ApiSpec,
  Callback,
  Model,
  Operation,
  Parameter,
  ServerEntry,
  TypeRef,
  Webhook,
} from '../../src/ir/types.js';

/**
 * A generated table of spec pairs for the approvals of `oagen diff` (#754).
 *
 * `baseSpec` is one document that has each node the differ compares.
 * `MUTATIONS` are small edits of it, one for each way a change can break.
 * `matrixPairs` gives each edit in both directions (so a removal is also an
 * addition), and seeded pairs of edits (so one change has more than one
 * part that breaks).
 */

const string: TypeRef = { kind: 'primitive', type: 'string' };
const integer: TypeRef = { kind: 'primitive', type: 'integer' };
const boolean: TypeRef = { kind: 'primitive', type: 'boolean' };
const model = (name: string): TypeRef => ({ kind: 'model', name });
const list = (items: TypeRef): TypeRef => ({ kind: 'array', items });

const param = (name: string, overrides: Partial<Parameter> = {}): Parameter => ({
  name,
  type: string,
  required: false,
  ...overrides,
});

const regional: ServerEntry = {
  url: 'https://{region}.api.example.com',
  variables: { region: { default: 'eu', enum: ['eu', 'us'] } },
};
const uploads: ServerEntry = {
  url: 'https://{zone}.uploads.example.com',
  variables: { zone: { default: 'a', enum: ['a', 'b'] } },
};

function callback(name: string, nested?: Callback[]): Callback {
  return {
    name,
    expression: '{$request.body#/callbackUrl}',
    httpMethod: 'post',
    headerParams: [param('X-Sig', { required: true })],
    queryParams: [param('attempt', { type: integer })],
    requestBody: model('PetEvent'),
    requestBodyRequired: true,
    requestBodyEncoding: 'json',
    requestBodyContentTypes: ['application/json'],
    responses: [{ statusCode: 200 }, { statusCode: 202 }],
    security: [[{ schemeName: 'key', scopes: [] }]],
    ...(nested ? { callbacks: nested } : {}),
  };
}

const models: Model[] = [
  {
    name: 'Pet',
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'name', type: string, required: true, constraints: { maxLength: 50 } },
      { name: 'tag', type: string, required: false },
      { name: 'status', type: { kind: 'enum', name: 'PetStatus' }, required: true },
    ],
  },
  {
    name: 'NewPet',
    constraints: { maxProperties: 10 },
    fields: [
      { name: 'name', type: string, required: true, constraints: { maxLength: 50 } },
      { name: 'tag', type: string, required: false },
      { name: 'ref', type: model('PetRef'), required: false },
    ],
  },
  { name: 'Owner', fields: [{ name: 'name', type: string, required: true }] },
  { name: 'Problem', fields: [{ name: 'message', type: string, required: true }] },
  {
    name: 'Shape',
    fields: [],
    variants: [model('Circle'), model('Square')],
    compositionKind: 'oneOf',
    discriminator: { property: 'type', mapping: { circle: 'Circle', square: 'Square' } },
  },
  { name: 'Circle', fields: [{ name: 'type', type: string, required: true }] },
  { name: 'Square', fields: [{ name: 'type', type: string, required: true }] },
  {
    // A union a request sends, with two variants that carry one label
    // (`string`) and each a limit of its own.
    name: 'PetRef',
    fields: [],
    variants: [
      { kind: 'primitive', type: 'string', constraints: { maxLength: 20 } },
      integer,
      { kind: 'primitive', type: 'string', constraints: { pattern: '^ref_' } },
    ],
    compositionKind: 'anyOf',
  },
  {
    name: 'PetEvent',
    fields: [
      { name: 'pet_id', type: string, required: true },
      { name: 'shape', type: model('Shape'), required: false },
    ],
  },
  { name: 'Legacy', fields: [{ name: 'id', type: string, required: true }] },
];

const listPets: Operation = {
  name: 'listPets',
  httpMethod: 'get',
  path: '/pets',
  pathParams: [],
  queryParams: [
    param('limit', { type: integer, default: 10, constraints: { maximum: 100 } }),
    param('cursor'),
    param('sort', { type: { kind: 'enum', name: 'Sort' } }),
  ],
  headerParams: [param('X-Trace')],
  cookieParams: [param('session')],
  response: list(model('Pet')),
  responseStatusCode: 200,
  responseHeaders: [{ name: 'X-Rate-Limit', type: integer, required: true }],
  errors: [{ statusCode: 404, type: model('Problem') }],
  defaultResponse: {
    type: model('Problem'),
    headers: [{ name: 'X-Request-Id', type: string, required: true }],
    contentTypes: ['application/json', 'application/problem+json'],
    contents: [
      { contentType: 'application/json', type: model('Problem') },
      { contentType: 'application/problem+json', type: model('Problem') },
    ],
  },
  rangeResponses: [{ range: '5XX', type: model('Problem') }],
  pagination: {
    strategy: 'cursor',
    param: 'cursor',
    limitParam: 'limit',
    dataPath: 'data',
    pageStart: 1,
    itemType: model('Pet'),
    envelopeFields: [
      { name: 'has_more', type: boolean, required: true },
      { name: 'total', type: integer, required: false },
    ],
    endOfIteration: { kind: 'hasMore', path: 'has_more' },
  },
  injectIdempotencyKey: false,
};

const createPet: Operation = {
  name: 'createPet',
  httpMethod: 'post',
  path: '/pets',
  servers: [uploads],
  pathParams: [],
  queryParams: [],
  headerParams: [],
  requestBody: model('NewPet'),
  requestBodyRequired: true,
  requestBodyEncoding: 'json',
  requestBodyContentTypes: ['application/json', 'application/x-www-form-urlencoded'],
  requestBodyContents: [
    { contentType: 'application/json', type: model('NewPet') },
    { contentType: 'application/x-www-form-urlencoded', type: model('NewPet') },
  ],
  response: model('Pet'),
  responseStatusCode: 201,
  errors: [],
  injectIdempotencyKey: true,
  security: [[{ schemeName: 'oauth', scopes: ['read:pets'] }]],
  callbacks: [callback('petAdopted', [callback('receipt')])],
};

const getPet: Operation = {
  name: 'getPet',
  httpMethod: 'get',
  path: '/pets/{id}',
  pathParams: [param('id', { required: true, constraints: { pattern: '^pet_' } })],
  queryParams: [],
  headerParams: [],
  response: model('Pet'),
  responseStatusCode: 200,
  responseContentTypes: ['application/json', 'application/xml'],
  responseContents: [
    { contentType: 'application/json', type: model('Pet') },
    { contentType: 'application/xml', type: model('Pet') },
  ],
  responseHeaders: [{ name: 'ETag', type: string, required: true }],
  successResponses: [
    {
      statusCode: 200,
      type: model('Pet'),
      headers: [{ name: 'ETag', type: string, required: true }],
      contentTypes: ['application/json', 'application/xml'],
      contents: [
        { contentType: 'application/json', type: model('Pet') },
        { contentType: 'application/xml', type: model('Pet') },
      ],
    },
    { statusCode: 202, type: model('Owner'), headers: [{ name: 'Retry-After', type: integer, required: true }] },
  ],
  errors: [{ statusCode: 404, type: model('Problem') }],
  injectIdempotencyKey: false,
};

const petReturned: Webhook = {
  name: 'petReturned',
  httpMethod: 'post',
  headerParams: [param('X-Sig', { required: true })],
  queryParams: [param('attempt', { type: integer })],
  requestBody: model('PetEvent'),
  requestBodyRequired: true,
  requestBodyEncoding: 'json',
  requestBodyContentTypes: ['application/json'],
  responses: [{ statusCode: 200 }, { statusCode: 202 }],
  security: [[{ schemeName: 'key', scopes: [] }]],
  callbacks: [callback('returnConfirmed')],
};

/** One document with each node the differ compares. A new object each time. */
export function baseSpec(): ApiSpec {
  return structuredClone({
    name: 'Pets',
    version: '1.0.0',
    baseUrl: 'https://eu.api.example.com',
    servers: [regional, { url: 'https://staging.api.example.com' }],
    auth: [
      { kind: 'apiKey', schemeName: 'key', in: 'header', name: 'X-Key' },
      {
        kind: 'oauth2',
        schemeName: 'oauth',
        flows: { clientCredentials: { tokenUrl: 'https://auth.example.com/token', scopes: { 'read:pets': 'Read' } } },
      },
    ],
    security: [[{ schemeName: 'key', scopes: [] }]],
    models,
    enums: [
      {
        name: 'PetStatus',
        values: [
          { name: 'available', value: 'available' },
          { name: 'sold', value: 'sold' },
        ],
      },
      {
        name: 'Sort',
        values: [
          { name: 'asc', value: 'asc' },
          { name: 'desc', value: 'desc' },
        ],
      },
      { name: 'LegacyKind', values: [{ name: 'a', value: 'a' }] },
    ],
    services: [
      { name: 'Pets', operations: [listPets, createPet, getPet] },
      {
        name: 'Admin',
        operations: [
          {
            name: 'purge',
            httpMethod: 'delete',
            path: '/admin/pets',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'primitive', type: 'unknown' },
            responseStatusCode: 204,
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ],
    webhooks: [petReturned, { ...petReturned, name: 'petLost', callbacks: undefined }],
    sdk: defaultSdkBehavior(),
  } satisfies ApiSpec);
}

/** One edit of `baseSpec`. `apply` changes the spec it is given. */
export interface Mutation {
  name: string;
  apply: (spec: ApiSpec) => void;
}

const op = (spec: ApiSpec, name: string): Operation => {
  const found = spec.services.flatMap((service) => service.operations).find((operation) => operation.name === name);
  if (!found) throw new Error(`no operation ${name}`);
  return found;
};
const mod = (spec: ApiSpec, name: string): Model => {
  const found = spec.models.find((entry) => entry.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
};
const field = (spec: ApiSpec, modelName: string, name: string) => {
  const found = mod(spec, modelName).fields.find((entry) => entry.name === name);
  if (!found) throw new Error(`no field ${modelName}.${name}`);
  return found;
};
const hook = (spec: ApiSpec, name: string): Webhook => {
  const found = spec.webhooks?.find((entry) => entry.name === name);
  if (!found) throw new Error(`no webhook ${name}`);
  return found;
};
const drop = <T extends { name: string }>(items: T[], name: string): T[] => {
  if (!items.some((item) => item.name === name)) throw new Error(`no ${name}`);
  return items.filter((item) => item.name !== name);
};

/** The edits of a request a receiver handles: a webhook or a callback, found by `find`. */
function receiverMutations(label: string, find: (spec: ApiSpec) => Webhook): Mutation[] {
  return [
    { name: `${label}: payload retyped`, apply: (spec) => void (find(spec).requestBody = model('Owner')) },
    { name: `${label}: payload removed`, apply: (spec) => void delete find(spec).requestBody },
    {
      name: `${label}: payload may be absent`,
      apply: (spec) => void (find(spec).requestBodyRequired = false),
    },
    {
      name: `${label}: payload re-encoded`,
      apply: (spec) => {
        find(spec).requestBodyEncoding = 'form-urlencoded';
        find(spec).requestBodyContentTypes = ['application/x-www-form-urlencoded'];
      },
    },
    {
      name: `${label}: payload media type added`,
      apply: (spec) => void find(spec).requestBodyContentTypes!.push('application/xml'),
    },
    {
      name: `${label}: accepted response removed`,
      apply: (spec) => void (find(spec).responses = [{ statusCode: 200 }]),
    },
    {
      name: `${label}: security replaced`,
      apply: (spec) => void (find(spec).security = [[{ schemeName: 'oauth', scopes: [] }]]),
    },
    { name: `${label}: header removed`, apply: (spec) => void (find(spec).headerParams = []) },
    { name: `${label}: header retyped`, apply: (spec) => void (find(spec).headerParams[0].type = integer) },
    {
      name: `${label}: header may be absent`,
      apply: (spec) => void (find(spec).headerParams[0].required = false),
    },
    {
      name: `${label}: query parameter re-encoded`,
      apply: (spec) => void (find(spec).queryParams[0].contentType = 'application/xml'),
    },
    {
      name: `${label}: query serialization changed`,
      apply: (spec) => void (find(spec).queryParams[0].explode = false),
    },
    {
      name: `${label}: query allows reserved characters`,
      apply: (spec) => void (find(spec).queryParams[0].allowReserved = true),
    },
    { name: `${label}: query parameter removed`, apply: (spec) => void (find(spec).queryParams = []) },
    // Additive on a receiver: the report has the change, and no part of it breaks.
    { name: `${label}: deprecated`, apply: (spec) => void (find(spec).deprecated = true) },
    { name: `${label}: tags`, apply: (spec) => void (find(spec).tags = ['events']) },
  ];
}

export const MUTATIONS: Mutation[] = [
  // Nodes removed (and, in the other direction, added).
  { name: 'model removed', apply: (spec) => void (spec.models = drop(spec.models, 'Legacy')) },
  { name: 'enum removed', apply: (spec) => void (spec.enums = drop(spec.enums, 'LegacyKind')) },
  // A node that only has a new name (#868): the name, and the one place that holds it.
  {
    name: 'model renamed',
    apply: (spec) => {
      mod(spec, 'Owner').name = 'Keeper';
      const accepted = op(spec, 'getPet').successResponses?.find((entry) => entry.statusCode === 202);
      if (!accepted) throw new Error('no 202 response');
      accepted.type = model('Keeper');
    },
  },
  {
    name: 'enum renamed',
    apply: (spec) => {
      const status = spec.enums.find((entry) => entry.name === 'PetStatus');
      if (!status) throw new Error('no PetStatus');
      status.name = 'Status';
      field(spec, 'Pet', 'status').type = { kind: 'enum', name: 'Status' };
    },
  },
  { name: 'service removed', apply: (spec) => void (spec.services = drop(spec.services, 'Admin')) },
  {
    name: 'operation removed',
    apply: (spec) => void (spec.services[0].operations = drop(spec.services[0].operations, 'getPet')),
  },
  { name: 'webhook removed', apply: (spec) => void (spec.webhooks = drop(spec.webhooks!, 'petLost')) },
  { name: 'callback removed', apply: (spec) => void (op(spec, 'createPet').callbacks = []) },
  {
    name: 'nested callback removed',
    apply: (spec) => void (op(spec, 'createPet').callbacks![0].callbacks = []),
  },
  { name: 'webhook callback removed', apply: (spec) => void (hook(spec, 'petReturned').callbacks = []) },

  // Servers.
  {
    name: 'first server replaced',
    apply: (spec) => {
      spec.servers![0] = { url: 'https://api.example.org' };
      spec.baseUrl = 'https://api.example.org';
    },
  },
  { name: 'second server removed', apply: (spec) => void spec.servers!.pop() },
  {
    name: 'servers reordered',
    apply: (spec) => {
      spec.servers!.reverse();
      spec.baseUrl = 'https://staging.api.example.com';
    },
  },
  {
    name: 'server variable default moved',
    apply: (spec) => {
      spec.servers![0].variables!.region.default = 'us';
      spec.baseUrl = 'https://us.api.example.com';
    },
  },
  {
    name: 'server variable enum value removed',
    apply: (spec) => void (spec.servers![0].variables!.region.enum = ['eu']),
  },
  {
    name: 'server variable enum values replaced',
    apply: (spec) => void (spec.servers![0].variables!.region.enum = ['eu', 'ap', 'sa']),
  },
  { name: 'server variable enum lifted', apply: (spec) => void delete spec.servers![0].variables!.region.enum },
  { name: 'server variable removed', apply: (spec) => void delete spec.servers![0].variables },
  {
    name: 'server declared twice',
    apply: (spec) => {
      spec.servers!.push(
        { url: 'https://{shard}.example.net', variables: { shard: { default: 'a' } } },
        { url: 'https://{shard}.example.net', variables: { shard: { default: 'b' } } },
      );
    },
  },
  {
    name: 'server declared twice, both moved',
    apply: (spec) => {
      spec.servers!.push(
        { url: 'https://{shard}.example.net', variables: { shard: { default: 'c' } } },
        { url: 'https://{shard}.example.net', variables: { shard: { default: 'd' } } },
      );
    },
  },

  // Security.
  {
    name: 'document security replaced',
    apply: (spec) => void (spec.security = [[{ schemeName: 'oauth', scopes: ['read:pets'] }]]),
  },
  { name: 'document security removed', apply: (spec) => void delete spec.security },
  {
    name: 'security scheme definition removed',
    apply: (spec) => void (spec.auth = spec.auth!.filter((scheme) => scheme.schemeName !== 'key')),
  },
  {
    name: 'security scheme header renamed',
    apply: (spec) => void (spec.auth![0] = { kind: 'apiKey', schemeName: 'key', in: 'header', name: 'X-Api-Key' }),
  },
  {
    name: 'security scheme kind changed',
    apply: (spec) => void (spec.auth![1] = { kind: 'bearer', schemeName: 'oauth' }),
  },
  {
    name: 'unused security scheme added',
    apply: (spec) => void spec.auth!.push({ kind: 'basic', schemeName: 'unused' }),
  },

  // Models.
  { name: 'model limit tightened', apply: (spec) => void (mod(spec, 'NewPet').constraints = { maxProperties: 5 }) },
  {
    name: 'required field added to a request model',
    apply: (spec) => void mod(spec, 'NewPet').fields.push({ name: 'kind', type: string, required: true }),
  },
  {
    name: 'optional field added',
    apply: (spec) => void mod(spec, 'Pet').fields.push({ name: 'note', type: string, required: false }),
  },
  { name: 'field removed', apply: (spec) => void (mod(spec, 'Pet').fields = drop(mod(spec, 'Pet').fields, 'tag')) },
  { name: 'field retyped', apply: (spec) => void (field(spec, 'Pet', 'id').type = integer) },
  { name: 'second field retyped', apply: (spec) => void (field(spec, 'Pet', 'name').type = integer) },
  { name: 'field made required', apply: (spec) => void (field(spec, 'NewPet', 'tag').required = true) },
  { name: 'field made read only', apply: (spec) => void (field(spec, 'Pet', 'id').readOnly = true) },
  {
    name: 'field limit tightened',
    apply: (spec) => void (field(spec, 'NewPet', 'name').constraints = { maxLength: 10 }),
  },
  { name: 'field deprecated', apply: (spec) => void (field(spec, 'Pet', 'tag').deprecated = true) },
  {
    name: 'variant removed',
    apply: (spec) => {
      mod(spec, 'Shape').variants = [model('Circle')];
      mod(spec, 'Shape').discriminator = { property: 'type', mapping: { circle: 'Circle' } };
    },
  },
  {
    name: 'discriminator moved',
    apply: (spec) => void (mod(spec, 'Shape').discriminator!.property = 'kind'),
  },
  { name: 'composition changed', apply: (spec) => void (mod(spec, 'Shape').compositionKind = 'anyOf') },
  {
    name: 'variant limit tightened',
    apply: (spec) =>
      void (mod(spec, 'PetRef').variants![0] = { kind: 'primitive', type: 'string', constraints: { maxLength: 5 } }),
  },

  {
    name: 'second variant of the same label limited',
    apply: (spec) =>
      void (mod(spec, 'PetRef').variants![2] = {
        kind: 'primitive',
        type: 'string',
        constraints: { pattern: '^ref_[a-z]+$' },
      }),
  },

  // Enums.
  { name: 'enum value removed', apply: (spec) => void spec.enums[1].values.pop() },
  { name: 'enum value changed', apply: (spec) => void (spec.enums[1].values[0].value = 'ascending') },
  {
    name: 'enum value added where the SDK reads it',
    apply: (spec) => void spec.enums[0].values.push({ name: 'lost', value: 'lost' }),
  },
  {
    name: 'enum value added where only requests send it',
    apply: (spec) => void spec.enums[1].values.push({ name: 'random', value: 'random' }),
  },

  // Operations: flags.
  { name: 'response retyped', apply: (spec) => void (op(spec, 'listPets').response = list(model('Owner'))) },
  { name: 'response status moved', apply: (spec) => void (op(spec, 'createPet').responseStatusCode = 200) },
  { name: 'request body retyped', apply: (spec) => void (op(spec, 'createPet').requestBody = model('Owner')) },
  {
    name: 'request body made optional',
    apply: (spec) => void (op(spec, 'createPet').requestBodyRequired = false),
  },
  {
    name: 'request body re-encoded',
    apply: (spec) => {
      const createOp = op(spec, 'createPet');
      createOp.requestBodyEncoding = 'form-urlencoded';
      createOp.requestBodyContentTypes = ['application/x-www-form-urlencoded'];
      createOp.requestBodyContents = [{ contentType: 'application/x-www-form-urlencoded', type: model('NewPet') }];
    },
  },
  {
    name: 'request body media type removed',
    apply: (spec) => {
      const createOp = op(spec, 'createPet');
      createOp.requestBodyContentTypes = ['application/json'];
      createOp.requestBodyContents = [{ contentType: 'application/json', type: model('NewPet') }];
    },
  },
  { name: 'http method changed', apply: (spec) => void (op(spec, 'createPet').httpMethod = 'put') },
  { name: 'path changed', apply: (spec) => void (op(spec, 'createPet').path = '/animals') },
  { name: 'pagination removed', apply: (spec) => void delete op(spec, 'listPets').pagination },
  {
    name: 'pagination strategy changed',
    apply: (spec) => void (op(spec, 'listPets').pagination!.strategy = 'offset'),
  },
  { name: 'pagination parameter changed', apply: (spec) => void (op(spec, 'listPets').pagination!.param = 'after') },
  {
    name: 'pagination limit parameter changed',
    apply: (spec) => void (op(spec, 'listPets').pagination!.limitParam = 'page_size'),
  },
  {
    name: 'pagination data path changed',
    apply: (spec) => void (op(spec, 'listPets').pagination!.dataPath = 'items'),
  },
  { name: 'pagination first page changed', apply: (spec) => void (op(spec, 'listPets').pagination!.pageStart = 0) },
  {
    name: 'pagination end of iteration changed',
    apply: (spec) => void (op(spec, 'listPets').pagination!.endOfIteration = { kind: 'totalCount', path: 'total' }),
  },
  {
    name: 'idempotency key no longer sent',
    apply: (spec) => void (op(spec, 'createPet').injectIdempotencyKey = false),
  },
  { name: 'error response removed', apply: (spec) => void (op(spec, 'listPets').errors = []) },
  { name: 'default response removed', apply: (spec) => void delete op(spec, 'listPets').defaultResponse },
  { name: 'range response removed', apply: (spec) => void delete op(spec, 'listPets').rangeResponses },
  {
    name: 'operation scope added',
    apply: (spec) =>
      void (op(spec, 'createPet').security = [[{ schemeName: 'oauth', scopes: ['read:pets', 'write:pets'] }]]),
  },
  { name: 'operation deprecated', apply: (spec) => void (op(spec, 'getPet').deprecated = true) },
  { name: 'operation tags', apply: (spec) => void (op(spec, 'getPet').tags = ['pets']) },

  // Operations: parameters.
  {
    name: 'query serialization changed',
    apply: (spec) => void (op(spec, 'listPets').queryParams[0].allowReserved = true),
  },
  {
    name: 'required parameter added',
    apply: (spec) => void op(spec, 'listPets').queryParams.push(param('owner', { required: true })),
  },
  {
    name: 'optional parameter added',
    apply: (spec) => void op(spec, 'listPets').queryParams.push(param('color')),
  },
  {
    name: 'parameter removed',
    apply: (spec) => void (op(spec, 'listPets').queryParams = drop(op(spec, 'listPets').queryParams, 'cursor')),
  },
  { name: 'header parameter removed', apply: (spec) => void (op(spec, 'listPets').headerParams = []) },
  { name: 'cookie parameter retyped', apply: (spec) => void (op(spec, 'listPets').cookieParams![0].type = integer) },
  { name: 'parameter made required', apply: (spec) => void (op(spec, 'listPets').queryParams[1].required = true) },
  { name: 'parameter default changed', apply: (spec) => void (op(spec, 'listPets').queryParams[0].default = 20) },
  {
    name: 'parameter limit tightened',
    apply: (spec) => void (op(spec, 'listPets').queryParams[0].constraints = { maximum: 50 }),
  },
  {
    name: 'path parameter limit tightened',
    apply: (spec) => void (op(spec, 'getPet').pathParams[0].constraints = { pattern: '^pet_[a-z]+$' }),
  },
  {
    name: 'parameter re-encoded',
    apply: (spec) => void (op(spec, 'listPets').queryParams[1].contentType = 'application/xml'),
  },
  {
    name: 'parameter of the same name added in another location',
    apply: (spec) => void op(spec, 'listPets').queryParams.push(param('X-Trace', { required: true })),
  },

  // Operations: response headers, media types, servers, envelope fields.
  {
    name: 'header serialization changed',
    apply: (spec) => void (op(spec, 'listPets').responseHeaders![0].explode = true),
  },
  {
    name: 'response header re-encoded',
    apply: (spec) => void (op(spec, 'listPets').responseHeaders![0].contentType = 'application/xml'),
  },
  { name: 'response header removed', apply: (spec) => void (op(spec, 'listPets').responseHeaders = []) },
  {
    name: 'response header retyped',
    apply: (spec) => void (op(spec, 'listPets').responseHeaders![0].type = string),
  },
  {
    name: 'response header may be absent',
    apply: (spec) => void (op(spec, 'listPets').responseHeaders![0].required = false),
  },
  {
    name: 'fallback response header removed',
    apply: (spec) => void (op(spec, 'listPets').defaultResponse!.headers = []),
  },
  {
    name: 'alternate success header removed',
    apply: (spec) => void (op(spec, 'getPet').successResponses![1].headers = []),
  },
  {
    name: 'response media type removed',
    apply: (spec) => {
      const getOp = op(spec, 'getPet');
      const json = [{ contentType: 'application/json', type: model('Pet') }];
      getOp.responseContentTypes = ['application/json'];
      getOp.responseContents = json;
      getOp.successResponses![0].contentTypes = ['application/json'];
      getOp.successResponses![0].contents = json;
    },
  },
  {
    name: 'fallback response media type removed',
    apply: (spec) => {
      const fallback = op(spec, 'listPets').defaultResponse!;
      fallback.contentTypes = ['application/json'];
      fallback.contents = [{ contentType: 'application/json', type: model('Problem') }];
    },
  },
  {
    name: 'operation server replaced',
    apply: (spec) => void (op(spec, 'createPet').servers = [{ url: 'https://uploads.example.org' }]),
  },
  {
    name: 'operation server variable default moved',
    apply: (spec) => void (op(spec, 'createPet').servers![0].variables!.zone.default = 'b'),
  },
  {
    name: 'operation server variable enum values removed',
    apply: (spec) => void (op(spec, 'createPet').servers![0].variables!.zone.enum = ['a', 'c']),
  },
  {
    name: 'operation server variable enum lifted',
    apply: (spec) => void delete op(spec, 'createPet').servers![0].variables!.zone.enum,
  },
  {
    name: 'operation server variable removed',
    apply: (spec) => void delete op(spec, 'createPet').servers![0].variables,
  },
  {
    name: 'operation server added',
    apply: (spec) => void op(spec, 'createPet').servers!.push({ url: 'https://backup.uploads.example.com' }),
  },
  {
    name: 'envelope field removed',
    apply: (spec) => void op(spec, 'listPets').pagination!.envelopeFields!.pop(),
  },
  {
    name: 'envelope field retyped',
    apply: (spec) => void (op(spec, 'listPets').pagination!.envelopeFields![0].type = string),
  },

  ...receiverMutations('webhook', (spec) => hook(spec, 'petReturned')),
  ...receiverMutations('callback', (spec) => op(spec, 'createPet').callbacks![0]),
  ...receiverMutations('nested callback', (spec) => op(spec, 'createPet').callbacks![0].callbacks![0]),
  ...receiverMutations('webhook callback', (spec) => hook(spec, 'petReturned').callbacks![0]),

  // The documents' versions, which no change reports.
  { name: 'version', apply: (spec) => void (spec.version = '2.0.0') },
];

/** One pair of the matrix: the two specs, and how the pair was made. */
export interface MatrixPair {
  name: string;
  oldSpec: ApiSpec;
  newSpec: ApiSpec;
}

/** A small seeded generator, so the table is the same in each run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function mutated(...mutations: Mutation[]): ApiSpec {
  const spec = baseSpec();
  for (const mutation of mutations) mutation.apply(spec);
  return spec;
}

/**
 * The table: each edit in both directions, then `combined` seeded pairs of
 * edits, each as `base → both`, `both → base` and `first → second`. A pair
 * of edits that cannot both apply is left out.
 */
export function matrixPairs(combined = 250): MatrixPair[] {
  const pairs: MatrixPair[] = [];
  for (const mutation of MUTATIONS) {
    pairs.push({ name: `base → ${mutation.name}`, oldSpec: baseSpec(), newSpec: mutated(mutation) });
    pairs.push({ name: `${mutation.name} → base`, oldSpec: mutated(mutation), newSpec: baseSpec() });
  }
  const limited = baseSpec();
  op(limited, 'listPets').responseHeaders![0].type = {
    kind: 'primitive',
    type: 'integer',
    constraints: { not: { const: 0 } },
  };
  hook(limited, 'petReturned').headerParams![0].constraints = { contentEncoding: 'base64' };
  op(limited, 'createPet').callbacks![0].headerParams![0].constraints = { contentEncoding: 'base64' };
  pairs.push({ name: 'received header, webhook and callback limits loosened', oldSpec: limited, newSpec: baseSpec() });
  const withDefault = baseSpec();
  field(withDefault, 'NewPet', 'tag').default = 'small';
  pairs.push({ name: 'base → field default added', oldSpec: baseSpec(), newSpec: withDefault });
  // A URL template a document declares twice: two changes of the report then
  // share their kind and their keys, and one entry covers both.
  const byName = (name: string): Mutation => MUTATIONS.find((mutation) => mutation.name === name)!;
  pairs.push({
    name: 'server declared twice → both moved',
    oldSpec: mutated(byName('server declared twice')),
    newSpec: mutated(byName('server declared twice, both moved')),
  });
  // Two entries of one list that carry one kind and one set of keys: the two
  // `string` variants of `PetRef`, each with a tightened limit.
  pairs.push({
    name: 'base → two variants of one label limited',
    oldSpec: baseSpec(),
    newSpec: mutated(byName('variant limit tightened'), byName('second variant of the same label limited')),
  });
  const random = seeded(754);
  const pick = (): Mutation => MUTATIONS[Math.floor(random() * MUTATIONS.length)];
  for (let i = 0; i < combined; i++) {
    const first = pick();
    const second = pick();
    if (first === second) continue;
    let both: ApiSpec;
    try {
      both = mutated(first, second);
    } catch {
      continue;
    }
    const label = `${first.name} + ${second.name}`;
    pairs.push({ name: `base → ${label}`, oldSpec: baseSpec(), newSpec: both });
    pairs.push({ name: `${label} → base`, oldSpec: both, newSpec: baseSpec() });
    pairs.push({ name: `${first.name} → ${second.name}`, oldSpec: mutated(first), newSpec: mutated(second) });
  }
  return pairs;
}
