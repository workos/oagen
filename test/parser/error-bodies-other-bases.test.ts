import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec, type ParseOptions } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import type { ApiSpec, Model } from '../../src/ir/types.js';

/**
 * Issue #778: since #755 the error-body fold keys a body on the bases it
 * names, and its names still spell fields only, so two inline `allOf`
 * bodies that extend different components ask for one shared name. The
 * one ordered second keeps the model the parser gave it, and the fold
 * warned with its remedy for two shapes of one name, "give the two the
 * same shape, or rename one" — which neither body can follow: the two are
 * meant to be different shapes, and neither has a name to change. The
 * fold now says nothing of a group it leaves when the group that holds
 * the name differs from it only in the components the bodies extend. The
 * models were what they were; only the warning went.
 *
 * Issue #792: such a group is still one shape, so it folds. It takes the
 * shared name with the components its bodies extend after the stem
 * (`ErrorBodyOnValidationError`), where it kept the models the parser
 * gave it (`CreatePetError400`). #778 asks for either name. Each test
 * below that pinned the parser's name now pins the spelled one, and still
 * asserts that nothing is printed.
 */

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

let warn: MockInstance;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-778-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

type Doc = Record<string, unknown>;
const R = (name: string): Doc => ({ $ref: `#/components/schemas/${name}` });
const string = { type: 'string' };
const integer = { type: 'integer' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const obj = (properties: Doc, required: string[] = [], more: Doc = {}): Doc => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  ...more,
});
const code = obj({ code: string });
/** An inline `allOf` of `$ref`s to `names`, then an object of its own (one that declares `code`). */
const based = (names: string[], own: Doc = code, more: Doc = {}): Doc => ({ allOf: [...names.map(R), own], ...more });
/** A body of the same fields that extends nothing. */
const plain = obj({ message: string, code: string }, ['message']);

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];

/** The issue's components, and the ones its neighbors name. */
const schemas: Doc = {
  Pet: obj({ id: string }, ['id']),
  PetError: obj({ message: string }, ['message']),
  ValidationError: obj({ message: string, fields: { type: 'array', items: string } }, ['message']),
  AuthError: obj({ message: string, realm: string }, ['message']),
  Retryable: obj({ retryAfter: integer }),
  Limited: obj({ retryAfter: integer }),
  // A bare alias of a base, and a base that is itself an `allOf` of another.
  Hop: R('PetError'),
  BaseError: obj({ message: string }, ['message']),
  DerivedError: { allOf: [R('BaseError')], properties: { hint: string } },
};

const document = (openapi: Version, paths: Doc, more: Doc = {}, components: Doc = {}, top: Doc = {}): Doc => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths,
  ...top,
  components: { schemas: { ...schemas, ...more }, ...components },
});
const created = { '201': { description: 'Created', ...json(R('Pet')) } };
const noContent = { '204': { description: 'No Content' } };
const error = (schema: unknown): Doc => ({ description: 'Error', ...json(schema) });
const STATUSES = ['400', '422', '409'];
/** `POST /pets` (`createPet`) answering `Pet` under `201`, and each of `bodies` under a status code: `400`, `422`, `409`. */
const createPet = (bodies: unknown[], responses: Doc = {}): Doc => ({
  '/pets': {
    post: {
      operationId: 'createPet',
      responses: {
        ...created,
        ...Object.fromEntries(bodies.map((body, i) => [STATUSES[i], error(body)])),
        ...responses,
      },
    },
  },
});
const OPERATIONS = ['createPet', 'deletePet', 'archivePet'];
/** One operation per body, each answering it under `400`. */
const operations = (bodies: unknown[]): Doc =>
  Object.fromEntries(
    bodies.map((body, i) => [
      `/pets/p${i}`,
      { delete: { operationId: OPERATIONS[i], responses: { ...noContent, '400': error(body) } } },
    ]),
  );

interface Read {
  /** Every warning the parse printed. */
  warnings: string[];
  /** One line per error body, as the issue's script prints it, a nested error body's indented under it. */
  errors: string[];
  spec: ApiSpec;
}

/** A model as the issue's script prints it: `ErrorBody bases [PetError] { message, code? }`. */
const describeModel = (model: Model): string =>
  `${model.name} bases [${(model.bases ?? []).map((base) => (base.kind === 'model' ? base.name : base.kind)).join(', ')}] { ${model.fields
    .map(({ name, required }) => `${name}${required ? '' : '?'}`)
    .join(', ')} }`;

/** Parses `doc` and reads what the issue's script reads: the warnings, and each error body's model with its bases. */
async function read(doc: unknown, options?: ParseOptions): Promise<Read> {
  warn.mockClear();
  const spec = await parseSpec(await writeDoc(doc), options);
  const warnings = warn.mock.calls.map(([message]) => String(message));
  const byName = new Map(spec.models.map((model) => [model.name, model]));
  const components = new Set(Object.keys(schemas));
  const errors: string[] = [];
  const nestedUnder = (model: Model, indent: string, seen: Set<string>): void => {
    for (const field of model.fields) {
      const names: string[] = [];
      const collect = (type: Model['fields'][number]['type']): void => {
        if (type.kind === 'model') names.push(type.name);
        else if (type.kind === 'array') collect(type.items);
        else if (type.kind === 'nullable') collect(type.inner);
        else if (type.kind === 'map') collect(type.valueType);
        else if (type.kind === 'union') type.variants.forEach(collect);
      };
      collect(field.type);
      for (const name of names) {
        const nested = byName.get(name);
        if (!nested || components.has(name) || seen.has(name)) continue;
        seen.add(name);
        errors.push(`${indent}${field.name}: ${describeModel(nested)}`);
        nestedUnder(nested, `${indent}    `, seen);
      }
    }
  };
  for (const op of spec.services.flatMap((service) => service.operations)) {
    const sites = [
      ...op.errors.map((entry) => ({ label: String(entry.statusCode), entry })),
      ...(op.rangeResponses ?? []).map((entry) => ({ label: entry.range, entry })),
    ];
    for (const { label, entry } of sites) {
      const types = [entry.type, ...(entry.contents ?? []).map((content) => content.type)];
      for (const type of new Set(types)) {
        const model = type?.kind === 'model' ? byName.get(type.name) : undefined;
        errors.push(`${op.name} ${label}: ${model ? describeModel(model) : (type?.kind ?? 'none')}`);
        if (model) nestedUnder(model, '    ', new Set([model.name]));
      }
    }
  }
  return { warnings, errors, spec };
}

/** The fold's warning for a name another shape holds, as it reads on every row that keeps it. */
const told = (
  left: string,
  name: string,
  holder: string,
  kept: string,
  remedy = 'give the two the same shape, or rename one',
) =>
  `[oagen] Warning: The shared error body ${left} would be named "${name}", which ${holder} already holds — keeping ${kept}; ${remedy}`;

/** The exit code of `oagen diff --old … --new …`. */
async function diffExit(oldDoc: unknown, newDoc: unknown): Promise<number> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const files = { old: await writeDoc(oldDoc, 'old.json'), new: await writeDoc(newDoc, 'new.json') };
    const failure = (await diffCommand(files).catch((e: unknown) => e)) as { exitCode: number };
    return failure.exitCode;
  } finally {
    log.mockRestore();
  }
}
/** What `diffSpecs` reports from `oldDoc` to `newDoc`, one change per line. */
async function diffLines(oldDoc: unknown, newDoc: unknown): Promise<string[]> {
  const [before, after] = [await parseSpec(await writeDoc(oldDoc)), await parseSpec(await writeDoc(newDoc))];
  return diffSpecs(before, after).changes.map((change) => {
    const named = change as { name?: string; operationName?: string; fieldChanges?: Array<Record<string, string>> };
    const fields = (named.fieldChanges ?? []).map((f) => `${f.classification} ${f.kind} ${f.fieldName}`).join('; ');
    return `${change.classification} ${change.kind} ${named.name ?? named.operationName}${fields ? ` [${fields}]` : ''}`;
  });
}

describe('#778 two error bodies that extend different components', () => {
  describe.each(VERSIONS)('OpenAPI %s', (openapi) => {
    const onValidation = based(['ValidationError']);
    const onPet = based(['PetError']);
    /** Each of `bodies` under a status code of `createPet`. */
    const statuses = (bodies: unknown[], more: Doc = {}) => read(document(openapi, createPet(bodies), more));

    describe('the issue’s documents', () => {
      it('parses `two-bases.json` without a warning, each body a model that names its base', async () => {
        const { warnings, errors } = await statuses([onValidation, onPet]);
        expect(warnings).toEqual([]);
        // The issue's script's two lines. The `400` body spells its component since #792.
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          'createPet 422: ErrorBody bases [PetError] { message, code? }',
        ]);
      });

      it('gives the same with the `422` body declaring `reason` instead of `code`', async () => {
        const { warnings, errors } = await statuses([onValidation, based(['PetError'], obj({ reason: string }))]);
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          'createPet 422: ErrorBody bases [PetError] { message, reason? }',
        ]);
      });

      it('gives the same with the two bodies on two operations', async () => {
        const paths = {
          ...createPet([onValidation]),
          '/pets/{petId}': {
            delete: {
              operationId: 'deletePet',
              parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
              responses: { ...noContent, '409': error(onPet) },
            },
          },
        };
        const { warnings, errors } = await read(document(openapi, paths));
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          'deletePet 409: ErrorBody bases [PetError] { message, code? }',
        ]);
      });

      it('leaves both as the parser built them with the fold off, as before', async () => {
        const { warnings, errors } = await read(document(openapi, createPet([onValidation, onPet])), {
          collapseErrorBodies: false,
        });
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: CreatePetError400 bases [ValidationError] { message, fields?, code? }',
          'createPet 422: CreatePetError422 bases [PetError] { message, code? }',
        ]);
      });

      it('still folds bodies on one base onto one model, and names a lone body from its fields', async () => {
        expect(await statuses([onPet, onPet])).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBody bases [PetError] { message, code? }',
            'createPet 422: ErrorBody bases [PetError] { message, code? }',
          ],
        });
        expect(await statuses([onValidation])).toMatchObject({
          warnings: [],
          errors: ['createPet 400: ErrorBody bases [ValidationError] { message, fields?, code? }'],
        });
      });
    });

    describe('where the two differ only in the components they extend: no warning, each group one model', () => {
      // Each row: the bodies, under `400`, `422` and `409`, and the models they are.
      const rows: Array<[string, unknown[], string[]]> = [
        [
          'three bases',
          [onValidation, based(['AuthError']), onPet],
          [
            'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
            'createPet 409: ErrorBodyOnPetError bases [PetError] { message, code? }',
            'createPet 422: ErrorBody bases [AuthError] { message, realm?, code? }',
          ],
        ],
        [
          'two bodies on one base beside one on another',
          [onValidation, based(['ValidationError'], obj({ hint: string })), onPet],
          [
            'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code?, hint? }',
            'createPet 409: ErrorBody bases [PetError] { message, code? }',
            'createPet 422: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code?, hint? }',
          ],
        ],
        [
          'one base beside the same and one more',
          [onPet, based(['PetError', 'Retryable'])],
          [
            'createPet 400: ErrorBodyOnPetError bases [PetError] { message, code? }',
            'createPet 422: ErrorBody bases [PetError, Retryable] { message, retryAfter?, code? }',
          ],
        ],
        [
          'one base beside two others',
          [onPet, based(['ValidationError', 'Retryable'])],
          [
            'createPet 400: ErrorBody bases [PetError] { message, code? }',
            'createPet 422: ErrorBodyOnValidationErrorAndRetryable bases [ValidationError, Retryable] { message, fields?, retryAfter?, code? }',
          ],
        ],
        [
          'two in another order beside one more',
          [based(['PetError', 'Retryable']), based(['Retryable', 'PetError', 'Limited'])],
          [
            'createPet 400: ErrorBody bases [PetError, Retryable] { message, retryAfter?, code? }',
            'createPet 422: ErrorBodyOnRetryableAndPetErrorAndLimited bases [Retryable, PetError, Limited] { retryAfter?, message, code? }',
          ],
        ],
        [
          'a base beside its own alias',
          [onPet, based(['Hop'])],
          [
            'createPet 400: ErrorBodyOnPetError bases [PetError] { message, code? }',
            'createPet 422: ErrorBody bases [Hop] { message, code? }',
          ],
        ],
        [
          'a base beside the one it is an `allOf` of',
          [based(['DerivedError']), based(['BaseError'])],
          [
            'createPet 400: ErrorBodyOnDerivedError bases [DerivedError] { hint?, message, code? }',
            'createPet 422: ErrorBody bases [BaseError] { message, code? }',
          ],
        ],
        [
          'a base beside itself and the one it is an `allOf` of',
          [based(['DerivedError']), based(['DerivedError', 'BaseError'])],
          [
            'createPet 400: ErrorBodyOnDerivedError bases [DerivedError] { hint?, message, code? }',
            'createPet 422: ErrorBody bases [DerivedError, BaseError] { hint?, message, code? }',
          ],
        ],
        [
          'bodies that also differ in their text',
          [
            based(['ValidationError'], code, { description: 'The request was not valid.' }),
            based(['PetError'], code, { description: 'The pet refused.' }),
          ],
          [
            'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
            'createPet 422: ErrorBody bases [PetError] { message, code? }',
          ],
        ],
        [
          'bodies that list other values for an optional string',
          [
            based(['ValidationError'], obj({ code: { type: 'string', enum: ['a', 'b'] } })),
            based(['PetError'], obj({ code: { type: 'string', enum: ['c', 'd'] } })),
          ],
          [
            'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
            'createPet 422: ErrorBody bases [PetError] { message, code? }',
          ],
        ],
        [
          'bodies that list other values for a required string, which the key reads as one string',
          [
            based(['ValidationError'], obj({ code: { type: 'string', enum: ['a', 'b'] } }, ['code'])),
            based(['PetError'], obj({ code: { type: 'string', enum: ['c', 'd'] } }, ['code'])),
          ],
          [
            'createPet 400: ErrorBodyOnValidationErrorWithCode bases [ValidationError] { message, fields?, code }',
            'createPet 422: ErrorBodyWithCode bases [PetError] { message, code }',
          ],
        ],
        [
          'bodies named from the one value both pin `code` to',
          [
            based(['ValidationError'], obj({ code: { type: 'string', const: 'pet_error' } }, ['code'])),
            based(['PetError'], obj({ code: { type: 'string', const: 'pet_error' } }, ['code'])),
          ],
          [
            'createPet 400: PetErrorErrorBodyOnValidationError bases [ValidationError] { message, fields?, code }',
            'createPet 422: PetErrorErrorBody bases [PetError] { message, code }',
          ],
        ],
        [
          'bodies named from the one value both pin `reason` to',
          [
            based(['ValidationError'], obj({ reason: { type: 'string', const: 'gone' } }, ['reason'])),
            based(['PetError'], obj({ reason: { type: 'string', const: 'gone' } }, ['reason'])),
          ],
          [
            'createPet 400: GoneReasonErrorBodyOnValidationError bases [ValidationError] { message, fields?, reason }',
            'createPet 422: GoneReasonErrorBody bases [PetError] { message, reason }',
          ],
        ],
      ];
      it.each(rows)('%s', async (_label, bodies, expected) => {
        const { warnings, errors } = await statuses(bodies);
        expect(warnings).toEqual([]);
        expect([...errors].sort()).toEqual([...expected].sort());
        // The other order of the bodies: no warning either, and the same models under the same names (#792).
        const reversed = await statuses([...bodies].reverse());
        expect(reversed.warnings).toEqual([]);
        const sharedModels = (lines: string[]): string[] =>
          lines.map((line) => line.replace(/^createPet \d+: /, '')).sort();
        expect(sharedModels(reversed.errors)).toEqual(sharedModels(errors));
        expect(sharedModels(errors).some((line) => line.startsWith('CreatePet'))).toBe(false);
      });

      it('reads the components at any depth: an error body nested under the two', async () => {
        const parent = (detail: unknown, required = ['message', 'detail']): Doc =>
          obj({ message: string, detail }, required);
        // One level down, under a required field: the parents ask for one name.
        expect(await statuses([parent(based(['Retryable'])), parent(based(['Limited']))])).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBodyOnRetryableWithCodeRetryAfterIntegerDetail bases [] { message, detail }',
            '    detail: ErrorBodyOnRetryableWithCodeRetryAfterIntegerDetailDetail bases [Retryable] { retryAfter?, code? }',
            'createPet 422: ErrorBodyWithCodeRetryAfterIntegerDetail bases [] { message, detail }',
            '    detail: ErrorBodyWithCodeRetryAfterIntegerDetailDetail bases [Limited] { retryAfter?, code? }',
          ],
        });
        // Under an optional field the parents are one shape, and the two nested bodies ask for one name.
        // Since #792 the parents are one model again, whose `detail` is either nested model.
        expect(
          await statuses([parent(based(['Retryable']), ['message']), parent(based(['Limited']), ['message'])]),
        ).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBody bases [] { message, detail? }',
            '    detail: ErrorBodyDetailOnRetryableWithCodeRetryAfterInteger bases [Retryable] { retryAfter?, code? }',
            '    detail: ErrorBodyDetailWithCodeRetryAfterInteger bases [Limited] { retryAfter?, code? }',
            'createPet 422: ErrorBody bases [] { message, detail? }',
            '    detail: ErrorBodyDetailOnRetryableWithCodeRetryAfterInteger bases [Retryable] { retryAfter?, code? }',
            '    detail: ErrorBodyDetailWithCodeRetryAfterInteger bases [Limited] { retryAfter?, code? }',
          ],
        });
        // Two levels down.
        const deep = (base: string): Doc => parent(obj({ inner: based([base]) }, ['inner']));
        expect(await statuses([deep('Retryable'), deep('Limited')])).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBodyOnRetryableWithCodeRetryAfterIntegerInnerDetail bases [] { message, detail }',
            '    detail: ErrorBodyOnRetryableWithCodeRetryAfterIntegerInnerDetailDetail bases [] { inner }',
            '        inner: ErrorBodyOnRetryableWithCodeRetryAfterIntegerInnerDetailDetailInner bases [Retryable] { retryAfter?, code? }',
            'createPet 422: ErrorBodyWithCodeRetryAfterIntegerInnerDetail bases [] { message, detail }',
            '    detail: ErrorBodyWithCodeRetryAfterIntegerInnerDetailDetail bases [] { inner }',
            '        inner: ErrorBodyWithCodeRetryAfterIntegerInnerDetailDetailInner bases [Limited] { retryAfter?, code? }',
          ],
        });
        // At both levels at once.
        expect(
          await statuses([
            based(['ValidationError'], obj({ detail: based(['Retryable']) }, ['detail'])),
            based(['PetError'], obj({ detail: based(['Limited']) }, ['detail'])),
          ]),
        ).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBodyOnValidationErrorAndRetryableWithCodeRetryAfterIntegerDetail bases [ValidationError] { message, fields?, detail }',
            '    detail: ErrorBodyOnValidationErrorAndRetryableWithCodeRetryAfterIntegerDetailDetail bases [Retryable] { retryAfter?, code? }',
            'createPet 422: ErrorBodyWithCodeRetryAfterIntegerDetail bases [PetError] { message, detail }',
            '    detail: ErrorBodyWithCodeRetryAfterIntegerDetailDetail bases [Limited] { retryAfter?, code? }',
          ],
        });
      });

      it('reads them under array items, map values and a union’s variant', async () => {
        const under = (wrap: (body: unknown) => unknown) => (base: string) =>
          obj({ message: string, details: wrap(based([base])) }, ['message', 'details']);
        const wraps: Record<string, (body: unknown) => unknown> = {
          items: (body) => ({ type: 'array', items: body }),
          values: (body) => ({ type: 'object', additionalProperties: body }),
          variant: (body) => ({ oneOf: [body, string] }),
        };
        const basesOf = ({ spec }: Read): string[] =>
          spec.models
            .filter((model) => !(model.name in schemas) && (model.bases ?? []).length > 0)
            .map((model) => describeModel(model));
        for (const [label, wrap] of Object.entries(wraps)) {
          const body = under(wrap);
          const result = await statuses([body('Retryable'), body('Limited')]);
          expect(result.warnings, label).toEqual([]);
          // Two parents, each with the nested body on its own base.
          expect(
            basesOf(result)
              .map((line) => line.replace(/^\S+ /, ''))
              .sort(),
            label,
          ).toEqual(['bases [Limited] { retryAfter?, code? }', 'bases [Retryable] { retryAfter?, code? }']);
          expect(new Set(result.errors.filter((line) => !line.startsWith(' '))).size, label).toBe(2);
        }
      });
    });

    describe('where the two stand', () => {
      const sites: Record<string, (first: unknown, second: unknown) => Doc> = {
        'two status codes of one operation': (first, second) => document(openapi, createPet([first, second])),
        'two operations': (first, second) => document(openapi, operations([first, second])),
        'a `4XX` range and a status code': (first, second) =>
          document(openapi, createPet([second], { '4XX': error(first) })),
        'two media types of one response': (first, second) =>
          document(
            openapi,
            createPet([], {
              '400': {
                description: 'Error',
                content: { 'application/json': { schema: first }, 'application/problem+json': { schema: second } },
              },
            }),
          ),
      };
      it.each(Object.keys(sites))('says nothing of the two at %s, in either order', async (site) => {
        for (const [first, second] of [
          [onValidation, onPet],
          [onPet, onValidation],
        ]) {
          const { warnings, spec } = await read(sites[site](first, second));
          expect(warnings).toEqual([]);
          // `ErrorBody` is the body on `PetError` wherever it stands; the other spells its component (#792).
          const inline = spec.models.filter((model) => !(model.name in schemas));
          expect(inline.map((model) => describeModel(model)).sort()).toEqual([
            'ErrorBody bases [PetError] { message, code? }',
            'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          ]);
        }
      });

      it('has nothing to say where one of the two is no body the fold reads, as before', async () => {
        const callback = {
          onChange: {
            '{$request.body#/url}': {
              post: {
                operationId: 'onChange',
                requestBody: json(R('Pet')),
                responses: { '200': { description: 'OK' }, '400': error(onPet) },
              },
            },
          },
        };
        const docs: Record<string, Doc> = {
          'the `default` response': document(openapi, createPet([onValidation], { default: error(onPet) })),
          'a `components/responses` entry': document(
            openapi,
            createPet([onValidation], { '409': { $ref: '#/components/responses/Conflict' } }),
            {},
            { responses: { Conflict: error(onPet) } },
          ),
          'a callback’s response': document(openapi, {
            '/pets': {
              post: {
                operationId: 'createPet',
                responses: { ...created, '400': error(onValidation) },
                callbacks: callback,
              },
            },
          }),
          ...(openapi === '3.1.0'
            ? {
                'a webhook’s response': document(
                  openapi,
                  createPet([onValidation]),
                  {},
                  {},
                  {
                    webhooks: {
                      petChanged: {
                        post: {
                          operationId: 'petChanged',
                          requestBody: json(R('Pet')),
                          responses: { '200': { description: 'OK' }, '400': error(onPet) },
                        },
                      },
                    },
                  },
                ),
              }
            : {}),
        };
        for (const [label, doc] of Object.entries(docs)) {
          const { warnings, errors } = await read(doc);
          expect(warnings, label).toEqual([]);
          // The one body the fold reads takes the name its fields give.
          expect(errors[0], label).toBe('createPet 400: ErrorBody bases [ValidationError] { message, fields?, code? }');
        }
      });
    });

    describe('where the warning stays: something else differs, or a name can be changed', () => {
      const extendsPet = 'extends PetError { message: string, code?: string }';
      const shared = (shape: string, name = 'ErrorBody') => `the shared error body "${name}" ${shape}`;
      const one = (name: string) => `model "${name}" as it is`;

      it('tells a body that extends a component of the plain one of its fields, and is answered by either remedy', async () => {
        // The warning the issue says fits.
        const { warnings, errors } = await statuses([plain, onPet]);
        expect(warnings).toEqual([
          told(extendsPet, 'ErrorBody', shared('{ message: string, code?: string }'), one('CreatePetError422')),
        ]);
        expect(errors).toEqual([
          'createPet 400: ErrorBody bases [] { message, code? }',
          'createPet 422: CreatePetError422 bases [PetError] { message, code? }',
        ]);
        // "give the two the same shape": both on the base, or both plain.
        expect((await statuses([onPet, onPet])).warnings).toEqual([]);
        expect((await statuses([plain, plain])).warnings).toEqual([]);
      });

      it('tells each of two bodies on other bases of the plain one that holds the name', async () => {
        const { warnings, errors } = await statuses([plain, onValidation, onPet]);
        expect(warnings).toEqual([
          told(extendsPet, 'ErrorBody', shared('{ message: string, code?: string }'), one('CreatePetError409')),
          told(
            'extends ValidationError { message: string, fields?: string[], code?: string }',
            'ErrorBody',
            shared('{ message: string, code?: string }'),
            one('CreatePetError422'),
          ),
        ]);
        expect(errors).toEqual([
          'createPet 400: ErrorBody bases [] { message, code? }',
          'createPet 409: CreatePetError409 bases [PetError] { message, code? }',
          'createPet 422: CreatePetError422 bases [ValidationError] { message, fields?, code? }',
        ]);
        // Written on a base of its own, the plain body leaves three that differ only in their bases.
        expect((await statuses([based(['AuthError']), onValidation, onPet])).warnings).toEqual([]);
      });

      it('tells two that extend the same components in another order, and is answered by writing them in one', async () => {
        const { warnings, errors } = await statuses([
          based(['PetError', 'Retryable']),
          based(['Retryable', 'PetError']),
        ]);
        expect(warnings).toEqual([
          told(
            'extends Retryable, PetError { retryAfter?: integer, message: string, code?: string }',
            'ErrorBody',
            shared('extends PetError, Retryable { message: string, retryAfter?: integer, code?: string }'),
            one('CreatePetError422'),
          ),
        ]);
        expect(errors).toEqual([
          'createPet 400: ErrorBody bases [PetError, Retryable] { message, retryAfter?, code? }',
          'createPet 422: CreatePetError422 bases [Retryable, PetError] { retryAfter?, message, code? }',
        ]);
        expect(await statuses([based(['PetError', 'Retryable']), based(['PetError', 'Retryable'])])).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBody bases [PetError, Retryable] { message, retryAfter?, code? }',
            'createPet 422: ErrorBody bases [PetError, Retryable] { message, retryAfter?, code? }',
          ],
        });
      });

      it('tells the same two one level down: a nested body beside a plain one, or in another order', async () => {
        const parent = (detail: unknown): Doc => obj({ message: string, detail }, ['message', 'detail']);
        const name = 'ErrorBodyWithCodeRetryAfterIntegerDetail';
        const beside = await statuses([
          parent(based(['Retryable'])),
          parent(obj({ retryAfter: integer, code: string })),
        ]);
        expect(beside.warnings).toEqual([
          told(
            '{ message: string, detail: CreatePetError400Detail }',
            name,
            shared('{ message: string, detail: CreatePetError422Detail }', name),
            one('CreatePetError400'),
          ),
        ]);
        expect((await statuses([parent(based(['Retryable'])), parent(based(['Retryable']))])).warnings).toEqual([]);
        const order = await statuses([
          parent(based(['Retryable', 'Limited'])),
          parent(based(['Limited', 'Retryable'])),
        ]);
        expect(order.warnings).toEqual([
          told(
            '{ message: string, detail: CreatePetError400Detail }',
            name,
            shared('{ message: string, detail: CreatePetError422Detail }', name),
            one('CreatePetError400'),
          ),
        ]);
        expect(
          (await statuses([parent(based(['Retryable', 'Limited'])), parent(based(['Retryable', 'Limited']))])).warnings,
        ).toEqual([]);
      });

      it('tells a body that names a base where the other names none, though the two extend other components elsewhere', async () => {
        const first = based(
          ['ValidationError'],
          obj({ detail: obj({ retryAfter: integer, code: string }) }, ['detail']),
        );
        const second = based(['PetError'], obj({ detail: based(['Limited']) }, ['detail']));
        const { warnings } = await statuses([first, second]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('would be named "ErrorBodyWithCodeRetryAfterIntegerDetail"');
        // With the nested body on a base on both sides, only components differ.
        const remedied = based(['ValidationError'], obj({ detail: based(['Limited']) }, ['detail']));
        expect((await statuses([remedied, second])).warnings).toEqual([]);
      });

      it('says nothing of the same components in another order under bodies that extend other ones', async () => {
        // No order of `detail`'s bases makes the two one shape: their parents extend other components.
        const { warnings, errors } = await statuses([
          based(['ValidationError'], obj({ detail: based(['Retryable', 'Limited']) }, ['detail'])),
          based(['PetError'], obj({ detail: based(['Limited', 'Retryable']) }, ['detail'])),
        ]);
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationErrorAndRetryableAndLimitedWithCodeRetryAfterIntegerDetail bases [ValidationError] { message, fields?, detail }',
          '    detail: ErrorBodyOnValidationErrorAndRetryableAndLimitedWithCodeRetryAfterIntegerDetailDetail bases [Retryable, Limited] { retryAfter?, code? }',
          'createPet 422: ErrorBodyWithCodeRetryAfterIntegerDetail bases [PetError] { message, detail }',
          '    detail: ErrorBodyWithCodeRetryAfterIntegerDetailDetail bases [Limited, Retryable] { retryAfter?, code? }',
        ]);
      });

      it('tells two that differ in a field too, whatever they extend', async () => {
        // `code_integer: string` and `code: integer` spell one name (#515).
        const fields = await statuses([
          based(['ValidationError'], obj({ code_integer: string }, ['code_integer'])),
          based(['PetError'], obj({ code: integer }, ['code'])),
        ]);
        expect(fields.warnings).toEqual([
          told(
            'extends PetError { message: string, code: integer }',
            'ErrorBodyWithCodeInteger',
            shared(
              'extends ValidationError { message: string, fields?: string[], code_integer: string }',
              'ErrorBodyWithCodeInteger',
            ),
            one('CreatePetError422'),
          ),
        ]);
        // Renaming the field tells them apart.
        expect(
          (
            await statuses([
              based(['ValidationError'], obj({ code_text: string }, ['code_text'])),
              based(['PetError'], obj({ code: integer }, ['code'])),
            ])
          ).warnings,
        ).toEqual([]);
        // A value pinned inside an array is shape no name spells.
        const listed = (base: string, ...values: string[]) =>
          based([base], obj({ codes: { type: 'array', items: { type: 'string', enum: values } } }, ['codes']));
        const arrays = await statuses([listed('ValidationError', 'a', 'b'), listed('PetError', 'c', 'd')]);
        expect(arrays.warnings).toHaveLength(1);
        expect(arrays.warnings[0]).toContain('would be named "ErrorBodyWithCodesList"');
        // With the same values on both, only the components differ.
        expect((await statuses([listed('ValidationError', 'a', 'b'), listed('PetError', 'a', 'b')])).warnings).toEqual(
          [],
        );
      });

      it('tells a body of a component that holds the name, whatever the component extends: it has a name to change', async () => {
        const onValidationComponent = { allOf: [R('ValidationError')], properties: { code: string } };
        // A plain component `ErrorBody`.
        const besidePlain = await statuses([onPet], { ErrorBody: plain });
        expect(besidePlain.warnings).toEqual([
          told(
            extendsPet,
            'ErrorBody',
            'component schema "ErrorBody" { message: string, code?: string }',
            one('CreatePetError400'),
          ),
        ]);
        // A component `ErrorBody` on another base than the body's.
        const besideBased = await statuses([onPet], { ErrorBody: onValidationComponent });
        expect(besideBased.warnings).toEqual([
          told(
            extendsPet,
            'ErrorBody',
            'component schema "ErrorBody" extends ValidationError { code?: string, message: string, fields?: string[] }',
            one('CreatePetError400'),
          ),
        ]);
        expect(besideBased.errors).toEqual(['createPet 400: CreatePetError400 bases [PetError] { message, code? }']);
        // "rename one": under another name the component leaves `ErrorBody` to the body.
        for (const component of [plain, onValidationComponent]) {
          expect(await statuses([onPet], { Problem: component })).toMatchObject({
            warnings: [],
            errors: ['createPet 400: ErrorBody bases [PetError] { message, code? }'],
          });
        }
        // "give the two the same shape": on the body's base, the component takes the body.
        expect(
          await statuses([onPet], { ErrorBody: { allOf: [R('PetError')], properties: { code: string } } }),
        ).toMatchObject({ warnings: [], errors: ['createPet 400: ErrorBody bases [PetError] { code?, message }'] });
        // Two bodies on other bases beside it: each is told of the component, none of the other.
        const two = await statuses([onValidation, onPet], { ErrorBody: plain });
        expect(two.warnings).toHaveLength(2);
        expect(two.warnings.every((warning) => warning.includes('which component schema "ErrorBody"'))).toBe(true);
        // Renamed, the component leaves the two, which differ only in their bases.
        expect((await statuses([onValidation, onPet], { Problem: plain })).warnings).toEqual([]);
      });

      it('tells a body of an inline enum’s name that is taken, as before: an enum extends nothing', async () => {
        const listing = (base: string) => based([base], obj({ status: { type: 'integer', enum: [404, 410] } }));
        const bodies = [listing('ValidationError'), listing('PetError')];
        // Free, the name is the one enum of both bodies, which differ only in their bases (both fold since #792).
        const free = await statuses(bodies);
        expect(free.warnings).toEqual([]);
        expect(free.spec.enums.map((e) => e.name)).toEqual(['ErrorBodyStatus404Or410']);
        // Held by an enum of other members, it leaves each body that would take it, with the enum's warning.
        // Since #792 that is both bodies: the one on `ValidationError` folds too, so the fold reads its enum.
        const taken = await statuses(bodies, { ErrorBodyStatus404Or410: { type: 'integer', enum: [1, 2] } });
        expect(taken.warnings).toEqual([
          '[oagen] Warning: The inline enum the shared error body extends PetError { message: string, status?: CreatePetError422Status } lists for "status" would be named "ErrorBodyStatus404Or410", which enum "ErrorBodyStatus404Or410" already holds — keeping model "CreatePetError422" as it is; rename one',
          '[oagen] Warning: The inline enum the shared error body extends ValidationError { message: string, fields?: string[], status?: CreatePetError400Status } lists for "status" would be named "ErrorBodyStatus404Or410", which enum "ErrorBodyStatus404Or410" already holds — keeping model "CreatePetError400" as it is; rename one',
        ]);
        // "rename one".
        expect((await statuses(bodies, { StatusCode: { type: 'integer', enum: [1, 2] } })).warnings).toEqual([]);
      });
    });

    describe('what is left as it was, and what #792 changed', () => {
      it('still gives the shared name to another body when a second base is added, which `oagen diff` reports', async () => {
        const oneBase = document(openapi, createPet([onValidation]));
        const twoBases = document(openapi, createPet([onValidation, onPet]));
        expect(await diffLines(oneBase, twoBases)).toEqual([
          'additive model-added ErrorBodyOnValidationError',
          'breaking model-modified ErrorBody [breaking field-removed fields]',
          'additive operation-modified createPet',
        ]);
        expect(await diffExit(oneBase, twoBases)).toBe(2);
      });

      it('folds two bodies on one base that lose the name onto one model that spells the base (#792)', async () => {
        const { warnings, errors } = await read(document(openapi, operations([onValidation, onValidation, onPet])));
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          'deletePet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          'archivePet 400: ErrorBody bases [PetError] { message, code? }',
        ]);
      });

      it('folds nothing and says nothing with the fold off', async () => {
        for (const bodies of [
          [onValidation, onPet],
          [plain, onPet],
          [based(['PetError', 'Retryable']), based(['Retryable', 'PetError'])],
        ]) {
          const { warnings, errors } = await read(document(openapi, createPet(bodies)), { collapseErrorBodies: false });
          expect(warnings).toEqual([]);
          expect(errors.map((line) => line.split(' bases ')[0])).toEqual([
            'createPet 400: CreatePetError400',
            'createPet 422: CreatePetError422',
          ]);
        }
      });
    });
  });
});
