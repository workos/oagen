import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveCommand } from '../../src/cli/resolve.js';
import { resolveOperations } from '../../src/ir/operation-hints.js';
import { validateModelHints, type ApiSpec } from '../../src/ir/types.js';
import { parseSpec } from '../../src/parser/parse.js';

// Follow-up of #823. The error for a `modelHints` value that names no service
// said that a service name comes from the first tag of the operation. The
// parser splits a tag by the first path segment of its operations, so one tag
// can give two services, and neither of them has the name of the tag. The
// message and the docs now state the rule that the tests below pin.

// The OpenAPI version changes no result of these tests. They run for one version.
const VERSIONS = ['3.1.0'];

/** One operation of a document: the method, the path, and the tags when it has some. */
type Op = [method: string, path: string, tags?: string[]];

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-service-name-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** A document with the operations in the order of the list. Each operation returns `Token`. */
function documentOf(openapi: string, operations: Op[]): unknown {
  const token = { $ref: '#/components/schemas/Token' };
  const responses = { 200: { description: 'ok', content: { 'application/json': { schema: token } } } };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [method, route, tags] of operations) {
    paths[route] = { ...paths[route], [method]: { ...(tags ? { tags } : {}), responses } };
  }
  return {
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths,
    components: { schemas: { Token: { type: 'object', properties: { access_token: { type: 'string' } } } } },
  };
}

/** The operations of each service, by the name of the service. The order of the document does not count. */
function servicesOf(spec: ApiSpec): Record<string, string[]> {
  return Object.fromEntries(
    spec.services.map((service) => [
      service.name,
      service.operations.map((op) => `${op.httpMethod.toUpperCase()} ${op.path}`).sort(),
    ]),
  );
}

const message = (service: string, model = 'Token'): string =>
  `modelHints: unknown service "${service}" for model "${model}". Hint values must match an IR service name (PascalCase). The parser names a service from the first tag of its operations or from their path. One tag can give more than one service: the parser splits a tag by the first path segment of its operations. \`oagen resolve\` prints the service of each operation.`;

/** The error of `validateModelHints` for one hint, as the CLI prints it. It is `undefined` for a valid hint. */
function errorOf(spec: ApiSpec, hints: Record<string, string>): string | undefined {
  try {
    validateModelHints(spec.models, spec.services, hints);
    return undefined;
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
}

// [the document, its operations, the services that the parser makes, a name that is not a service]
const ROWS: [string, Op[], Record<string, string[]>, string][] = [
  // The first tag names the service.
  [
    'one tag, one first path segment',
    [
      ['get', '/sessions', ['Auth']],
      ['get', '/sessions/{id}', ['Auth']],
    ],
    { Auth: ['GET /sessions', 'GET /sessions/{id}'] },
    'Sessions',
  ],
  [
    'two tags on one operation: the first one names the service',
    [['get', '/sessions', ['Auth', 'Admin']]],
    { Auth: ['GET /sessions'] },
    'Admin',
  ],
  [
    'two tags on one operation, in the other order',
    [['get', '/sessions', ['Admin', 'Auth']]],
    { Admin: ['GET /sessions'] },
    'Auth',
  ],
  [
    'two tags on one path, one for each method',
    [
      ['get', '/sessions', ['Auth']],
      ['post', '/sessions', ['Admin']],
    ],
    { Auth: ['GET /sessions'], Admin: ['POST /sessions'] },
    'Sessions',
  ],
  ['a first tag with no name', [['get', '/sessions', ['-', 'Auth']]], { Auth: ['GET /sessions'] }, 'Sessions'],
  [
    'one tag, two paths below one first segment that is not the tag',
    [
      ['get', '/api/v1/sessions', ['Auth']],
      ['post', '/api/v1/token/refresh', ['Auth']],
    ],
    { Auth: ['GET /api/v1/sessions', 'POST /api/v1/token/refresh'] },
    'Sessions',
  ],
  // The parser splits the tag: each operation is in the service of its first path segment.
  [
    'one tag, two first path segments',
    [
      ['get', '/sessions', ['Auth']],
      ['post', '/token/refresh', ['Auth']],
    ],
    { Sessions: ['GET /sessions'], Token: ['POST /token/refresh'] },
    'Auth',
  ],
  [
    'one tag, three first path segments',
    [
      ['get', '/sessions', ['Auth']],
      ['post', '/token/refresh', ['Auth']],
      ['get', '/jwks', ['Auth']],
    ],
    { Sessions: ['GET /sessions'], Token: ['POST /token/refresh'], Jwks: ['GET /jwks'] },
    'Auth',
  ],
  [
    'one tag that has the name of one of its two first path segments',
    [
      ['get', '/sessions', ['Sessions']],
      ['post', '/token/refresh', ['Sessions']],
    ],
    { Sessions: ['GET /sessions'], Token: ['POST /token/refresh'] },
    'Auth',
  ],
  [
    'one tag, a parameter and a literal as the first path segment: the parameter stays with the tag',
    [
      ['get', '/{tenant}/sessions', ['Auth']],
      ['get', '/sessions', ['Auth']],
    ],
    { Auth: ['GET /{tenant}/sessions'], Sessions: ['GET /sessions'] },
    'Tenant',
  ],
  [
    'a part of a split tag with the name of the service of another tag',
    [
      ['get', '/sessions', ['Auth']],
      ['post', '/token/refresh', ['Auth']],
      ['get', '/token', ['Token']],
    ],
    { Sessions: ['GET /sessions'], Token: ['GET /token', 'POST /token/refresh'] },
    'Auth',
  ],
  [
    'a part of a split tag with the name of a service that a path names',
    [
      ['get', '/sessions', ['Auth']],
      ['post', '/token/refresh', ['Auth']],
      ['get', '/token'],
    ],
    { Sessions: ['GET /sessions'], Token: ['GET /token', 'POST /token/refresh'] },
    'Auth',
  ],
  // No tag: the path names the service.
  [
    'no tag',
    [
      ['get', '/sessions'],
      ['post', '/token/refresh'],
    ],
    { Sessions: ['GET /sessions'], Token: ['POST /token/refresh'] },
    'Auth',
  ],
  [
    'no tag, below an API root',
    [
      ['get', '/api/v1/sessions'],
      ['post', '/api/v1/token/refresh'],
    ],
    { Sessions: ['GET /api/v1/sessions'], Token: ['POST /api/v1/token/refresh'] },
    'Api',
  ],
  [
    'no tag, a parameter as the first path segment',
    [['get', '/{tenant}/sessions']],
    { Default: ['GET /{tenant}/sessions'] },
    'Sessions',
  ],
  [
    'a tag on one operation and no tag on the other',
    [
      ['get', '/sessions', ['Auth']],
      ['post', '/token/refresh'],
    ],
    { Auth: ['GET /sessions'], Token: ['POST /token/refresh'] },
    'Sessions',
  ],
];

describe.each(VERSIONS)('the service that a modelHints value can name, OpenAPI %s', (openapi) => {
  describe.each(ROWS)('%s', (_name, operations, services, notAService) => {
    it.each([
      ['the paths as written', operations],
      ['the paths in the other order', [...operations].reverse()],
    ])('gives the same services with %s', async (_order, ordered) => {
      const spec = await parseSpec(await writeDoc(documentOf(openapi, ordered)));

      expect(servicesOf(spec)).toEqual(services);
    });

    it('takes each service as a hint value, and no other name', async () => {
      const spec = await parseSpec(await writeDoc(documentOf(openapi, operations)));

      for (const service of Object.keys(services)) {
        expect(errorOf(spec, { Token: service })).toBeUndefined();
      }
      expect(errorOf(spec, { Token: notAService })).toBe(`ConfigError: ${message(notAService)}`);
    });
  });

  // The smallest document: the tag `Auth` is on each operation, and `Auth` is not a service.
  describe('a tag that the parser splits', () => {
    const split: Op[] = [
      ['get', '/sessions', ['Auth']],
      ['post', '/token/refresh', ['Auth']],
    ];

    it('stops on the name of the tag, and the message does not say that the tag is the name', async () => {
      const spec = await parseSpec(await writeDoc(documentOf(openapi, split)));

      // Before: `… Hint values must match an IR service name (PascalCase,
      // derived from the operation's first tag).` The first tag is `Auth`.
      expect(errorOf(spec, { Token: 'Auth' })).toMatchInlineSnapshot(
        `"ConfigError: modelHints: unknown service "Auth" for model "Token". Hint values must match an IR service name (PascalCase). The parser names a service from the first tag of its operations or from their path. One tag can give more than one service: the parser splits a tag by the first path segment of its operations. \`oagen resolve\` prints the service of each operation."`,
      );
      expect(errorOf(spec, { Token: 'Auth' })).not.toContain('derived from');
    });

    it('still names the model first when the two names are unknown', async () => {
      const spec = await parseSpec(await writeDoc(documentOf(openapi, split)));

      expect(errorOf(spec, { Nope: 'Auth' })).toBe(
        'ConfigError: modelHints: unknown model "Nope". Hint keys must match an IR model name (post-cleanSchemaName/schemaNameTransform).',
      );
    });

    it('prints the service of each operation with `oagen resolve`, as the message says', async () => {
      const file = await writeDoc(documentOf(openapi, split));
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));

      await resolveCommand({ spec: file });

      expect(lines.slice(0, 4)).toEqual([
        '| Service | Method | Path | Resolved Name | Hint | Mount On |',
        '|---|---|---|---|---|---|',
        '| Sessions | GET | /sessions | `list_sessions` |  |  |',
        '| Token | POST | /token/refresh | `create_refresh` |  |  |',
      ]);
    });

    it('applies a mount rule for a service, and not a mount rule for the tag', async () => {
      const spec = await parseSpec(await writeDoc(documentOf(openapi, split)));

      // `mountRules` has no check: a key that matches no service has no effect.
      const mounts = resolveOperations(spec, undefined, { Auth: 'Elsewhere', Token: 'Tokens' });

      expect(mounts.map((r) => `${r.service.name} -> ${r.mountOn}`)).toEqual([
        'Sessions -> Sessions',
        'Token -> Tokens',
      ]);
    });
  });
});
