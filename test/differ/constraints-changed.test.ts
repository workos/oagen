/**
 * Issue #599: `oagen diff` compared a field's or parameter's type,
 * requiredness, access flags, deprecation and extensions, but never its
 * `constraints` — `typeRefsEqual` compares a primitive by `type` and
 * `format` only — so a `pattern` narrowed, a `maxLength` lowered or a
 * `minimum` raised on the same node was no change at all: `diffSpecs`
 * returned `[]` and the command exited 0, though a value a caller sends
 * today can be rejected by the new document.
 *
 * The limits are now compared on every node that carries them (the type's
 * at every level included) through `constraintsShift`, and reported as a
 * `field-constraints-changed`, `param-constraints-changed`,
 * `header-constraints-changed` or `variant-constraints-changed` entry, or
 * as `constraintsChanged` on a `model-modified` change: breaking when a
 * keyword was tightened on a request-facing site, additive when loosened or
 * on a site the SDK only reads.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffFields, diffModels } from '../../src/differ/models.js';
import { diffOperations } from '../../src/differ/operations.js';
import { diffWebhooks } from '../../src/differ/webhooks.js';
import {
  constraintsShift,
  constraintsTightened,
  integerBounds,
  keywordTightened,
  pairVariants,
  readLimits,
} from '../../src/differ/constraints.js';
import {
  classifyConstraintsChange,
  classifyFieldChange,
  classifyParamChange,
  classifyResponseHeaderChange,
  constraintsDetails,
} from '../../src/differ/classify.js';
import type { Change, FieldChange, ParamChange } from '../../src/differ/types.js';
import { diffCommand } from '../../src/cli/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import type { ApiSpec, Constraints, Model, Operation, TypeRef, Webhook } from '../../src/ir/types.js';

const OPENAPI_VERSIONS = ['3.1.0', '3.0.3'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_OPENAPI_VERSION = ['3.1.0'] as const;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** Writes an OpenAPI document to a fresh temp dir and returns its path. */
async function writeSpec(name: string, doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-599-'));
  dirs.push(dir);
  const file = path.join(dir, `${name}.json`);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** Parses a document written to a temp file. */
async function parse(name: string, doc: unknown): Promise<ApiSpec> {
  return parseSpec(await writeSpec(name, doc));
}

/** The exit code `oagen diff` ends with for the two documents. */
async function exitCodeOf(oldDoc: unknown, newDoc: unknown): Promise<number> {
  const [oldPath, newPath] = [await writeSpec('old', oldDoc), await writeSpec('new', newDoc)];
  const error = (await diffCommand({ old: oldPath, new: newPath }).catch((e: unknown) => e)) as { exitCode: number };
  return error.exitCode;
}

const jsonBody = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const petRef = { $ref: '#/components/schemas/Pet' };

interface IssueLimits {
  pattern?: string;
  maxLength?: number;
  minimum?: number;
}

/**
 * The issue's document: `GET /pets/{petId}` (`getPet`) with a path parameter
 * `petId` of `{ type: string, pattern }` and a query parameter `limit` of
 * `{ type: integer, minimum }`, returning `Pet`, and `POST /pets`
 * (`createPet`) taking `Pet`, whose `name` is `{ type: string, maxLength }`
 * and `id` `{ type: string, pattern }`. A limit left out is not declared.
 */
function issueDoc(openapi: string, limits: IssueLimits, over: { pet?: Record<string, unknown> } = {}) {
  const pattern = limits.pattern !== undefined ? { pattern: limits.pattern } : {};
  const maxLength = limits.maxLength !== undefined ? { maxLength: limits.maxLength } : {};
  const minimum = limits.minimum !== undefined ? { minimum: limits.minimum } : {};
  return {
    openapi,
    info: { title: 'repro', version: '1' },
    paths: {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [
            { name: 'petId', in: 'path', required: true, schema: { type: 'string', ...pattern } },
            { name: 'limit', in: 'query', schema: { type: 'integer', ...minimum } },
          ],
          responses: { '200': { description: 'ok', ...jsonBody(petRef) } },
        },
      },
      '/pets': {
        post: {
          operationId: 'createPet',
          requestBody: jsonBody(petRef),
          responses: { '201': { description: 'ok', ...jsonBody(petRef) } },
        },
      },
    },
    components: {
      schemas: {
        Pet: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', ...maxLength },
            id: { type: 'string', ...pattern },
          },
          ...over.pet,
        },
      },
    },
  };
}

const ISSUE_OLD: IssueLimits = { pattern: '^pet_[0-9A-Z]{26}$', maxLength: 100, minimum: 1 };
const ISSUE_NEW: IssueLimits = { pattern: '^pet_[0-9A-Z]{12}$', maxLength: 10, minimum: 5 };

/** The issue's `show`: the three sites' `constraints`. */
const show = ({ models, services }: ApiSpec) => {
  const getPet = services[0].operations.find((o) => o.name === 'getPet')!;
  return {
    'Pet.name': models.find((m) => m.name === 'Pet')!.fields.find((f) => f.name === 'name')!.constraints,
    petId: getPet.pathParams[0].constraints,
    limit: getPet.queryParams[0].constraints,
  };
};

const fieldChangesOf = (changes: Change[], name: string): FieldChange[] | undefined => {
  const change = changes.find((c) => c.kind === 'model-modified' && c.name === name);
  return change?.kind === 'model-modified' ? change.fieldChanges : undefined;
};

const paramChangesOf = (changes: Change[], operationName: string): ParamChange[] | undefined => {
  const change = changes.find((c) => c.kind === 'operation-modified' && c.operationName === operationName);
  return change?.kind === 'operation-modified' ? change.paramChanges : undefined;
};

/**
 * A document with `Pet` taken by `POST /pets` and returned by `GET
 * /pets/{petId}` (so `Pet` is both-facing), `Owner` returned by `GET
 * /owners/{ownerId}` alone (response-only), each built from the given
 * schemas, plus whatever `extra` adds to `paths` and `components`.
 */
function petsDoc(
  openapi: string,
  schemas: Record<string, unknown>,
  extra: { paths?: Record<string, unknown>; getPet?: Record<string, unknown>; webhooks?: Record<string, unknown> } = {},
) {
  return {
    openapi,
    info: { title: 'pets', version: '1' },
    paths: {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok', ...jsonBody(petRef) } },
          ...extra.getPet,
        },
      },
      '/pets': {
        post: {
          operationId: 'createPet',
          requestBody: jsonBody(petRef),
          responses: { '201': { description: 'ok', ...jsonBody(petRef) } },
        },
      },
      ...(schemas.Owner
        ? {
            '/owners/{ownerId}': {
              get: {
                operationId: 'getOwner',
                parameters: [{ name: 'ownerId', in: 'path', required: true, schema: { type: 'string' } }],
                responses: { '200': { description: 'ok', ...jsonBody({ $ref: '#/components/schemas/Owner' }) } },
              },
            },
          }
        : {}),
      ...extra.paths,
    },
    ...(extra.webhooks ? { webhooks: extra.webhooks } : {}),
    components: { schemas },
  };
}

const petWith = (properties: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: { id: { type: 'string' }, ...properties },
  ...over,
});

describe('#599', () => {
  beforeAll(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  describe("the issue's repro", () => {
    for (const openapi of ONE_OPENAPI_VERSION) {
      it(`reports the two fields and the two parameters, breaking, and exits 2 (OpenAPI ${openapi})`, async () => {
        const oldSpec = await parse('old', issueDoc(openapi, ISSUE_OLD));
        const newSpec = await parse('new', issueDoc(openapi, ISSUE_NEW));
        expect(show(oldSpec)).toEqual({
          'Pet.name': { maxLength: 100 },
          petId: { pattern: '^pet_[0-9A-Z]{26}$' },
          limit: { minimum: 1 },
        });
        expect(show(newSpec)).toEqual({
          'Pet.name': { maxLength: 10 },
          petId: { pattern: '^pet_[0-9A-Z]{12}$' },
          limit: { minimum: 5 },
        });

        const report = diffSpecs(oldSpec, newSpec);
        expect(report.changes.map((c) => c.kind)).toEqual(['model-modified', 'operation-modified']);
        expect(report.changes[0]).toEqual({
          kind: 'model-modified',
          name: 'Pet',
          fieldChanges: [
            {
              kind: 'field-constraints-changed',
              fieldName: 'name',
              classification: 'breaking',
              oldConstraints: { maxLength: 100 },
              newConstraints: { maxLength: 10 },
              details: 'maxLength 100 → 10',
            },
            {
              kind: 'field-constraints-changed',
              fieldName: 'id',
              classification: 'breaking',
              oldConstraints: { pattern: '^pet_[0-9A-Z]{26}$' },
              newConstraints: { pattern: '^pet_[0-9A-Z]{12}$' },
              details: "pattern '^pet_[0-9A-Z]{26}$' → '^pet_[0-9A-Z]{12}$'",
            },
          ],
          deprecatedChanged: false,
          classification: 'breaking',
        });
        expect(report.changes[1]).toMatchObject({
          kind: 'operation-modified',
          serviceName: 'Pets',
          operationName: 'getPet',
          paramChanges: [
            {
              kind: 'param-constraints-changed',
              paramName: 'petId',
              paramLocation: 'path',
              classification: 'breaking',
              oldConstraints: { pattern: '^pet_[0-9A-Z]{26}$' },
              newConstraints: { pattern: '^pet_[0-9A-Z]{12}$' },
              details: "pattern '^pet_[0-9A-Z]{26}$' → '^pet_[0-9A-Z]{12}$'",
            },
            {
              kind: 'param-constraints-changed',
              paramName: 'limit',
              paramLocation: 'query',
              classification: 'breaking',
              oldConstraints: { minimum: 1 },
              newConstraints: { minimum: 5 },
              details: 'minimum 1 → 5',
            },
          ],
          classification: 'breaking',
        });
        // Limits are not mirrored into `behaviorChanges`.
        expect(report.behaviorChanges).toEqual([]);
        expect(report.summary).toEqual({
          added: 0,
          removed: 0,
          modified: 2,
          breaking: 2,
          additive: 0,
          behaviorChanges: 0,
        });

        expect(await exitCodeOf(issueDoc(openapi, ISSUE_OLD), issueDoc(openapi, ISSUE_NEW))).toBe(2);
        expect(await exitCodeOf(issueDoc(openapi, ISSUE_OLD), issueDoc(openapi, ISSUE_OLD))).toBe(0);
      });

      it(`reports the reverse edit with the loosened bounds additive and the rewritten patterns breaking still (OpenAPI ${openapi})`, async () => {
        const oldSpec = await parse('old', issueDoc(openapi, ISSUE_NEW));
        const newSpec = await parse('new', issueDoc(openapi, ISSUE_OLD));
        const report = diffSpecs(oldSpec, newSpec);
        expect(fieldChangesOf(report.changes, 'Pet')).toEqual([
          {
            kind: 'field-constraints-changed',
            fieldName: 'name',
            classification: 'additive',
            oldConstraints: { maxLength: 10 },
            newConstraints: { maxLength: 100 },
            details: 'maxLength 10 → 100',
          },
          {
            kind: 'field-constraints-changed',
            fieldName: 'id',
            classification: 'breaking',
            oldConstraints: { pattern: '^pet_[0-9A-Z]{12}$' },
            newConstraints: { pattern: '^pet_[0-9A-Z]{26}$' },
            details: "pattern '^pet_[0-9A-Z]{12}$' → '^pet_[0-9A-Z]{26}$'",
          },
        ]);
        expect(paramChangesOf(report.changes, 'getPet')).toMatchObject([
          { kind: 'param-constraints-changed', paramName: 'petId', classification: 'breaking' },
          {
            kind: 'param-constraints-changed',
            paramName: 'limit',
            classification: 'additive',
            details: 'minimum 5 → 1',
          },
        ]);
        expect(report.summary.breaking).toBe(2);
        expect(await exitCodeOf(issueDoc(openapi, ISSUE_NEW), issueDoc(openapi, ISSUE_OLD))).toBe(2);
      });

      it(`still reports a change whose only content is a loosened limit, additive, exit 1 (OpenAPI ${openapi})`, async () => {
        const before = issueDoc(openapi, ISSUE_OLD);
        // `maxLength` raised, `minimum` lowered, the patterns kept.
        const loosened = issueDoc(openapi, { ...ISSUE_OLD, maxLength: 200, minimum: 0 });
        const report = diffSpecs(await parse('old', before), await parse('new', loosened));
        expect(report.changes).toMatchObject([
          {
            kind: 'model-modified',
            name: 'Pet',
            fieldChanges: [{ kind: 'field-constraints-changed', fieldName: 'name', classification: 'additive' }],
            classification: 'additive',
          },
          {
            kind: 'operation-modified',
            operationName: 'getPet',
            paramChanges: [
              {
                kind: 'param-constraints-changed',
                paramName: 'limit',
                classification: 'additive',
                details: 'minimum 1 → 0',
              },
            ],
            classification: 'additive',
          },
        ]);
        expect(report.summary).toMatchObject({ modified: 2, breaking: 0, additive: 2 });
        expect(await exitCodeOf(before, loosened)).toBe(1);
        expect(await exitCodeOf(loosened, before)).toBe(2);

        // A limit removed is loosened too; one added, tightened.
        const unlimited = issueDoc(openapi, {});
        expect(diffSpecs(await parse('old', before), await parse('new', unlimited)).changes).toMatchObject([
          {
            kind: 'model-modified',
            fieldChanges: [
              {
                kind: 'field-constraints-changed',
                fieldName: 'name',
                classification: 'additive',
                oldConstraints: { maxLength: 100 },
                details: 'maxLength 100 → <unset>',
              },
              {
                kind: 'field-constraints-changed',
                fieldName: 'id',
                classification: 'additive',
                details: "pattern '^pet_[0-9A-Z]{26}$' → <unset>",
              },
            ],
            classification: 'additive',
          },
          {
            kind: 'operation-modified',
            paramChanges: [
              { paramName: 'petId', classification: 'additive', details: "pattern '^pet_[0-9A-Z]{26}$' → <unset>" },
              { paramName: 'limit', classification: 'additive', details: 'minimum 1 → <unset>' },
            ],
            classification: 'additive',
          },
        ]);
        expect(
          fieldChangesOf(diffSpecs(await parse('old', unlimited), await parse('new', before)).changes, 'Pet'),
        ).toEqual([
          {
            kind: 'field-constraints-changed',
            fieldName: 'name',
            classification: 'breaking',
            newConstraints: { maxLength: 100 },
            details: 'maxLength <unset> → 100',
          },
          {
            kind: 'field-constraints-changed',
            fieldName: 'id',
            classification: 'breaking',
            newConstraints: { pattern: '^pet_[0-9A-Z]{26}$' },
            details: "pattern <unset> → '^pet_[0-9A-Z]{26}$'",
          },
        ]);
        expect(await exitCodeOf(before, unlimited)).toBe(1);
        expect(await exitCodeOf(unlimited, before)).toBe(2);
      });
    }
  });

  describe('keywordTightened — the per-keyword direction', () => {
    it('reads a keyword added as tightened and one removed as loosened, whichever it is', () => {
      const samples: Array<[keyof Constraints, unknown]> = [
        ['minimum', 1],
        ['maximum', 1],
        ['exclusiveMinimum', 1],
        ['exclusiveMaximum', 1],
        ['multipleOf', 2],
        ['minLength', 1],
        ['maxLength', 1],
        ['pattern', '^a'],
        ['minItems', 1],
        ['maxItems', 1],
        ['uniqueItems', true],
        ['minProperties', 1],
        ['maxProperties', 1],
        ['dependentRequired', { a: ['b'] }],
      ];
      for (const [keyword, value] of samples) {
        expect(keywordTightened(keyword, undefined, value), `${keyword} added`).toBe(true);
        expect(keywordTightened(keyword, value, undefined), `${keyword} removed`).toBe(false);
      }
    });

    it('reads a lower bound added at its default, or a dependentRequired that requires nothing, as rejecting nothing (#659 review round 2)', () => {
      for (const keyword of ['minLength', 'minItems', 'minProperties'] as const) {
        expect(keywordTightened(keyword, undefined, 0), `${keyword}: 0 added`).toBe(false);
        expect(keywordTightened(keyword, 0, undefined), `${keyword}: 0 removed`).toBe(false);
        expect(keywordTightened(keyword, undefined, 1), `${keyword}: 1 added`).toBe(true);
        expect(keywordTightened(keyword, 0, 1), `${keyword} 0 → 1`).toBe(true);
      }
      // Removed from below its default, the default is back (round 3); removed from above it, loosened.
      expect(keywordTightened('minItems', 3, undefined)).toBe(false);
      expect(keywordTightened('minLength', 0, undefined)).toBe(false);
      // Without `contains` the two match bounds do not constrain anything (round 4).
      for (const [before, after] of [
        [undefined, 0],
        [undefined, 1],
        [undefined, 2],
        [0, undefined],
        [2, undefined],
        [0, 2],
        [2, 0],
      ] as const) {
        expect(keywordTightened('minContains', before, after), `minContains ${before} → ${after}`).toBe(false);
        expect(keywordTightened('maxContains', before, after), `maxContains ${before} → ${after}`).toBe(false);
      }
      expect(constraintsTightened({ minContains: 0 }, undefined)).toBe(false);
      expect(constraintsTightened({ minContains: 0, maxContains: 3 }, { maxContains: 1 })).toBe(false);
      expect(constraintsTightened({ minContains: 0, minItems: 0 }, { minItems: 1 })).toBe(true);
      expect(keywordTightened('dependentRequired', undefined, { a: [] })).toBe(false);
      expect(keywordTightened('dependentRequired', undefined, { a: [], b: ['c'] })).toBe(true);
      expect(keywordTightened('dependentRequired', { a: [] }, { a: [], b: [] })).toBe(false);
      // An upper bound, a pattern, a multiple or uniqueness added admits fewer values than none.
      expect(keywordTightened('maxLength', undefined, 0)).toBe(true);
      expect(keywordTightened('uniqueItems', undefined, true)).toBe(true);
      expect(keywordTightened('uniqueItems', undefined, false)).toBe(false);
      expect(constraintsTightened(undefined, { minLength: 0, minItems: 0 })).toBe(false);
      expect(constraintsTightened(undefined, { minLength: 0, maxLength: 5 })).toBe(true);
    });

    it('reads an upper bound lowered and a lower bound raised as tightened, the reverse moves as loosened', () => {
      for (const keyword of ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'] as const) {
        expect(keywordTightened(keyword, 10, 5), `${keyword} lowered`).toBe(true);
        expect(keywordTightened(keyword, 5, 10), `${keyword} raised`).toBe(false);
      }
      for (const keyword of ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'] as const) {
        expect(keywordTightened(keyword, 5, 10), `${keyword} raised`).toBe(true);
        expect(keywordTightened(keyword, 10, 5), `${keyword} lowered`).toBe(false);
      }
    });

    it('reads a changed pattern or multipleOf as tightened, and uniqueItems by what it becomes', () => {
      expect(keywordTightened('pattern', '^a', '^b')).toBe(true);
      expect(keywordTightened('multipleOf', 2, 4)).toBe(true);
      expect(keywordTightened('multipleOf', 4, 2)).toBe(true);
      expect(keywordTightened('uniqueItems', false, true)).toBe(true);
      expect(keywordTightened('uniqueItems', true, false)).toBe(false);
    });

    it('reads dependentRequired as tightened when a property requires a name it did not, or is newly listed', () => {
      expect(keywordTightened('dependentRequired', { a: ['b'] }, { a: ['b', 'c'] })).toBe(true);
      expect(keywordTightened('dependentRequired', { a: ['b', 'c'] }, { a: ['b'] })).toBe(false);
      expect(keywordTightened('dependentRequired', { a: ['b'] }, { a: ['b'], d: ['e'] })).toBe(true);
      expect(keywordTightened('dependentRequired', { a: ['b'], d: ['e'] }, { a: ['b'] })).toBe(false);
      // One property narrowed and another widened: something was tightened.
      expect(keywordTightened('dependentRequired', { a: ['b', 'c'] }, { a: ['b'], d: ['e'] })).toBe(true);
    });
  });

  describe('constraintsShift — what one site reports', () => {
    const string = (constraints?: Constraints): TypeRef => ({
      kind: 'primitive',
      type: 'string',
      ...(constraints ? { constraints } : {}),
    });
    const integer = (constraints?: Constraints): TypeRef => ({
      kind: 'primitive',
      type: 'integer',
      ...(constraints ? { constraints } : {}),
    });
    const array = (items: TypeRef, constraints?: Constraints): TypeRef => ({
      kind: 'array',
      items,
      ...(constraints ? { constraints } : {}),
    });
    const map = (valueType: TypeRef, constraints?: Constraints): TypeRef => ({
      kind: 'map',
      valueType,
      ...(constraints ? { constraints } : {}),
    });
    const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });
    const union = (variants: TypeRef[], constraints?: Constraints): TypeRef => ({
      kind: 'union',
      variants,
      ...(constraints ? { constraints } : {}),
    });
    const field = (type: TypeRef, constraints?: Constraints) => ({ type, ...(constraints ? { constraints } : {}) });

    it('returns nothing for two sites with the same limits, keyword order and dependentRequired order aside', () => {
      expect(
        constraintsShift(
          field(string(), { minLength: 1, maxLength: 5 }),
          field(string(), { maxLength: 5, minLength: 1 }),
        ),
      ).toBeUndefined();
      expect(constraintsShift(field(string()), field(string()))).toBeUndefined();
      expect(
        constraintsShift(
          { constraints: { dependentRequired: { a: ['b', 'c'], d: ['e'] } } },
          { constraints: { dependentRequired: { d: ['e'], a: ['c', 'b'] } } },
        ),
      ).toBeUndefined();
    });

    it('names every keyword that moved in one fixed order, old → new, whatever order the sites list them in', () => {
      const shift = constraintsShift(
        field(string(), { maxLength: 5, minLength: 1, pattern: '^a' }),
        field(string(), { pattern: '^b', minLength: 2, maxLength: 4, multipleOf: 2 }),
      );
      expect(shift).toEqual({
        oldConstraints: { maxLength: 5, minLength: 1, pattern: '^a' },
        newConstraints: { pattern: '^b', minLength: 2, maxLength: 4, multipleOf: 2 },
        details: "multipleOf <unset> → 2; minLength 1 → 2; maxLength 5 → 4; pattern '^a' → '^b'",
        tightened: true,
      });
      expect(constraintsShift(field(string(), { maxLength: 5 }), field(string(), { maxLength: 6 }))).toEqual({
        oldConstraints: { maxLength: 5 },
        newConstraints: { maxLength: 6 },
        details: 'maxLength 5 → 6',
        tightened: false,
      });
    });

    it('prints uniqueItems and dependentRequired as the document means them', () => {
      expect(constraintsShift({ constraints: { uniqueItems: true } }, {})).toEqual({
        oldConstraints: { uniqueItems: true },
        details: 'uniqueItems true → <unset>',
        tightened: false,
      });
      expect(
        constraintsShift(
          { constraints: { dependentRequired: { a: ['b'] } } },
          { constraints: { dependentRequired: { d: ['e'], a: ['c', 'b'] } } },
        ),
      ).toEqual({
        oldConstraints: { dependentRequired: { a: ['b'] } },
        newConstraints: { dependentRequired: { d: ['e'], a: ['c', 'b'] } },
        details: 'dependentRequired {"a":["b"]} → {"a":["b","c"],"d":["e"]}',
        tightened: true,
      });
    });

    it("reads the site's own limits, else its type's, so a header or a variant is read from its type", () => {
      // A field whose own copy differs from its type's (a hand-built IR) is read from its own.
      expect(
        constraintsShift(field(string({ maxLength: 9 }), { maxLength: 5 }), field(string(), { maxLength: 3 })),
      ).toEqual({
        oldConstraints: { maxLength: 5 },
        newConstraints: { maxLength: 3 },
        details: 'maxLength 5 → 3',
        tightened: true,
      });
      // A header carries none of its own: its type's are the site's.
      expect(constraintsShift({ type: string({ pattern: '^req_' }) }, { type: string({ pattern: '^rq_' }) })).toEqual({
        oldConstraints: { pattern: '^req_' },
        newConstraints: { pattern: '^rq_' },
        details: "pattern '^req_' → '^rq_'",
        tightened: true,
      });
      // A nullable wrapper carries none: its `inner` does.
      expect(
        constraintsShift({ type: nullable(string({ maxLength: 5 })) }, { type: string({ maxLength: 3 }) }),
      ).toEqual({
        oldConstraints: { maxLength: 5 },
        newConstraints: { maxLength: 3 },
        details: 'maxLength 5 → 3',
        tightened: true,
      });
    });

    it("names a nested level by the path to it, and carries the site's own sides for it", () => {
      expect(
        constraintsShift(
          field(array(string({ pattern: '^tag_' }), { maxItems: 10 }), { maxItems: 10 }),
          field(array(string({ pattern: '^tg_' }), { maxItems: 5 }), { maxItems: 5 }),
        ),
      ).toEqual({
        oldConstraints: { maxItems: 10 },
        newConstraints: { maxItems: 5 },
        details: "maxItems 10 → 5; items.pattern '^tag_' → '^tg_'",
        tightened: true,
      });
      // A nested level alone: the sides are the site's own, here none.
      expect(constraintsShift(field(array(string({ pattern: '^tag_' }))), field(array(string())))).toEqual({
        details: "items.pattern '^tag_' → <unset>",
        tightened: false,
      });
      expect(constraintsShift(field(map(string({ maxLength: 5 }))), field(map(string({ maxLength: 3 }))))).toEqual({
        details: 'valueType.maxLength 5 → 3',
        tightened: true,
      });
      expect(
        constraintsShift(
          field(array(array(string({ maxLength: 10 }), { uniqueItems: true })), { minItems: 1 }),
          field(array(array(string({ maxLength: 5 }))), { minItems: 1 }),
        ),
      ).toEqual({
        oldConstraints: { minItems: 1 },
        newConstraints: { minItems: 1 },
        details: 'items.uniqueItems true → <unset>; items.items.maxLength 10 → 5',
        tightened: true,
      });
      // Through a nullable wrapper on either side.
      expect(
        constraintsShift(field(array(nullable(string({ pattern: '^a' })))), field(array(string({ pattern: '^b' })))),
      ).toEqual({
        details: "items.pattern '^a' → '^b'",
        tightened: true,
      });
      // A union's own keywords, then each variant's.
      expect(
        constraintsShift(
          field(union([string({ pattern: '^pet_' }), integer({ minimum: 0 })], { maxLength: 20 }), { maxLength: 20 }),
          field(union([string({ pattern: '^pt_' }), integer({ minimum: 1 })], { maxLength: 10 }), { maxLength: 10 }),
        ),
      ).toEqual({
        oldConstraints: { maxLength: 20 },
        newConstraints: { maxLength: 10 },
        details: "maxLength 20 → 10; variants[0].pattern '^pet_' → '^pt_'; variants[1].minimum 0 → 1",
        tightened: true,
      });
    });

    it('leaves two levels of different kinds to the type change, comparing only what both carry', () => {
      // An array become a string: the sites' own keywords still compare.
      expect(
        constraintsShift(field(array(string({ pattern: '^a' })), { minItems: 1 }), field(string(), { maxLength: 5 })),
      ).toEqual({
        oldConstraints: { minItems: 1 },
        newConstraints: { maxLength: 5 },
        details: 'maxLength <unset> → 5; minItems 1 → <unset>',
        tightened: true,
      });
      // Items become a model: the items' limits have no counterpart.
      expect(
        constraintsShift(field(array(string({ pattern: '^a' }))), field(array({ kind: 'model', name: 'Tag' }))),
      ).toEqual({
        details: "items.pattern '^a' → <unset>",
        tightened: false,
      });
    });

    it('pairs a union’s variants by type, the same limits preferred, so a reorder reports nothing and a kept variant reports under its new index', () => {
      const a = string({ pattern: '^a' });
      const b = string({ pattern: '^b' });
      const c = string({ pattern: '^c' });
      expect(pairVariants([a, b], [b, a])).toEqual(
        new Map([
          [0, b],
          [1, a],
        ]),
      );
      expect(constraintsShift(field(union([a, b])), field(union([b, a])))).toBeUndefined();
      expect(pairVariants([a, b], [a, c])).toEqual(
        new Map([
          [0, a],
          [1, b],
        ]),
      );
      expect(constraintsShift(field(union([a, b])), field(union([a, c])))).toEqual({
        details: "variants[1].pattern '^b' → '^c'",
        tightened: true,
      });
      // A union that gained a variant still reports its kept variants' limits, under the new index.
      expect(pairVariants([a, integer()], [integer(), { kind: 'primitive', type: 'boolean' }, c])).toEqual(
        new Map([
          [0, integer()],
          [2, a],
        ]),
      );
      expect(
        constraintsShift(
          field(union([a, integer()])),
          field(union([integer(), { kind: 'primitive', type: 'boolean' }, c])),
        ),
      ).toEqual({ details: "variants[2].pattern '^a' → '^c'", tightened: true });
      // A variant swapped for another type pairs with nothing.
      expect(pairVariants([a], [integer()])).toEqual(new Map());
    });
  });

  describe('classification by site', () => {
    it('classifies a field’s limits by direction: tightened breaking unless the model is response-only, loosened additive', () => {
      for (const direction of ['request', 'both', 'unknown'] as const) {
        expect(classifyConstraintsChange(true, direction)).toBe('breaking');
        expect(classifyConstraintsChange(false, direction)).toBe('additive');
        expect(classifyFieldChange('field-constraints-changed', 'name', true, direction)).toEqual({
          kind: 'field-constraints-changed',
          fieldName: 'name',
          classification: 'breaking',
        });
      }
      expect(classifyConstraintsChange(true, 'response')).toBe('additive');
      expect(classifyFieldChange('field-constraints-changed', 'name', true, 'response').classification).toBe(
        'additive',
      );
      expect(classifyFieldChange('field-constraints-changed', 'name', false).classification).toBe('additive');
      expect(constraintsDetails({ details: 'maxLength 100 → 10', tightened: true }, 'response')).toBe(
        'maxLength 100 → 10; tightened on a response-only model',
      );
      expect(constraintsDetails({ details: 'maxLength 100 → 10', tightened: true }, 'both')).toBe('maxLength 100 → 10');
      expect(constraintsDetails({ details: 'maxLength 10 → 100', tightened: false }, 'response')).toBe(
        'maxLength 10 → 100',
      );
    });

    it('classifies an operation parameter from the caller’s side and a response header from the reader’s', () => {
      expect(classifyParamChange('param-constraints-changed', 'limit', true)).toEqual({
        kind: 'param-constraints-changed',
        paramName: 'limit',
        classification: 'breaking',
      });
      expect(classifyParamChange('param-constraints-changed', 'limit', false).classification).toBe('additive');
      expect(classifyResponseHeaderChange('header-constraints-changed', 'X-Request-Id')).toEqual({
        kind: 'header-constraints-changed',
        headerName: 'X-Request-Id',
        classification: 'additive',
      });
    });

    it('softens a tightened limit on a response-only model, naming it in details, through diffModels', () => {
      const owner = (maxLength: number): Model => ({
        name: 'Owner',
        fields: [
          {
            name: 'name',
            type: { kind: 'primitive', type: 'string', constraints: { maxLength } },
            required: true,
            constraints: { maxLength },
          },
        ],
      });
      const directions = new Map([['Owner', 'response' as const]]);
      expect(diffModels([owner(100)], [owner(10)], directions)).toEqual([
        {
          kind: 'model-modified',
          name: 'Owner',
          fieldChanges: [
            {
              kind: 'field-constraints-changed',
              fieldName: 'name',
              classification: 'additive',
              oldConstraints: { maxLength: 100 },
              newConstraints: { maxLength: 10 },
              details: 'maxLength 100 → 10; tightened on a response-only model',
            },
          ],
          deprecatedChanged: false,
          classification: 'additive',
        },
      ]);
      expect(diffModels([owner(100)], [owner(10)])).toMatchObject([
        { classification: 'breaking', fieldChanges: [{ classification: 'breaking', details: 'maxLength 100 → 10' }] },
      ]);
      expect(diffFields(owner(100), owner(10), 'request')).toMatchObject([{ classification: 'breaking' }]);
      expect(diffFields(owner(10), owner(100), 'request')).toMatchObject([
        { classification: 'additive', details: 'maxLength 10 → 100' },
      ]);
    });
  });

  describe('every site, parsed', () => {
    for (const openapi of ONE_OPENAPI_VERSION) {
      it(`reports a limit on an array's items, a map's values and an inline union's variant by its level (OpenAPI ${openapi})`, async () => {
        const pet = (tagPattern: string, labelMax: number, refPattern: string, maxItems: number) =>
          petWith({
            tags: { type: 'array', maxItems, items: { type: 'string', pattern: tagPattern } },
            labels: { type: 'object', additionalProperties: { type: 'string', maxLength: labelMax } },
            ref: { anyOf: [{ type: 'string', pattern: refPattern }, { type: 'string' }] },
          });
        const oldSpec = await parse('old', petsDoc(openapi, { Pet: pet('^tag_', 5, '^pet_', 10) }));
        const newSpec = await parse('new', petsDoc(openapi, { Pet: pet('^tg_', 3, '^pt_', 5) }));
        expect(fieldChangesOf(diffSpecs(oldSpec, newSpec).changes, 'Pet')).toEqual([
          {
            kind: 'field-constraints-changed',
            fieldName: 'tags',
            classification: 'breaking',
            oldConstraints: { maxItems: 10 },
            newConstraints: { maxItems: 5 },
            details: "maxItems 10 → 5; items.pattern '^tag_' → '^tg_'",
          },
          {
            kind: 'field-constraints-changed',
            fieldName: 'labels',
            classification: 'breaking',
            details: 'valueType.maxLength 5 → 3',
          },
          {
            kind: 'field-constraints-changed',
            fieldName: 'ref',
            classification: 'breaking',
            details: "variants[0].pattern '^pet_' → '^pt_'",
          },
        ]);
        // The reverse: `maxItems` and the values' `maxLength` raised are
        // loosened, while a rewritten pattern is tightened either way, so
        // `tags` (its items' pattern) and `ref` stay breaking.
        expect(fieldChangesOf(diffSpecs(newSpec, oldSpec).changes, 'Pet')).toMatchObject([
          { fieldName: 'tags', classification: 'breaking', details: "maxItems 5 → 10; items.pattern '^tg_' → '^tag_'" },
          { fieldName: 'labels', classification: 'additive', details: 'valueType.maxLength 3 → 5' },
          { fieldName: 'ref', classification: 'breaking', details: "variants[0].pattern '^pt_' → '^pet_'" },
        ]);
      });

      it(`reports a parameter in every location from the caller's side, and the same edit on a webhook's or a callback's parameter additive (OpenAPI ${openapi})`, async () => {
        const params = (limits: { pattern: string; minimum: number; maxLength: number; sig: string }) => [
          { name: 'petId', in: 'path', required: true, schema: { type: 'string', pattern: limits.pattern } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: limits.minimum } },
          { name: 'X-Request-Id', in: 'header', schema: { type: 'string', maxLength: limits.maxLength } },
          { name: 'session', in: 'cookie', schema: { type: 'string', pattern: limits.sig } },
        ];
        const received = (sig: string) => [
          { name: 'X-Signature', in: 'header', schema: { type: 'string', pattern: sig } },
        ];
        const doc = (limits: { pattern: string; minimum: number; maxLength: number; sig: string }) =>
          petsDoc(
            openapi,
            { Pet: petWith({}) },
            {
              getPet: {
                parameters: params(limits),
                callbacks: {
                  adopted: {
                    '{$request.query.callbackUrl}': {
                      post: {
                        parameters: received(limits.sig),
                        requestBody: jsonBody({ type: 'object', properties: { petId: { type: 'string' } } }),
                        responses: { '200': { description: 'ok' } },
                      },
                    },
                  },
                },
              },
              webhooks: {
                petAdopted: {
                  post: {
                    parameters: received(limits.sig),
                    requestBody: jsonBody({ type: 'object', properties: { petId: { type: 'string' } } }),
                    responses: { '200': { description: 'ok' } },
                  },
                },
              },
            },
          );
        const oldSpec = await parse('old', doc({ pattern: '^pet_', minimum: 1, maxLength: 36, sig: '^sig_' }));
        const newSpec = await parse('new', doc({ pattern: '^pt_', minimum: 5, maxLength: 32, sig: '^sg_' }));
        const report = diffSpecs(oldSpec, newSpec);
        expect(paramChangesOf(report.changes, 'getPet')).toEqual([
          {
            kind: 'param-constraints-changed',
            paramName: 'petId',
            classification: 'breaking',
            paramLocation: 'path',
            oldConstraints: { pattern: '^pet_' },
            newConstraints: { pattern: '^pt_' },
            details: "pattern '^pet_' → '^pt_'",
          },
          {
            kind: 'param-constraints-changed',
            paramName: 'limit',
            classification: 'breaking',
            paramLocation: 'query',
            oldConstraints: { minimum: 1 },
            newConstraints: { minimum: 5 },
            details: 'minimum 1 → 5',
          },
          {
            kind: 'param-constraints-changed',
            paramName: 'X-Request-Id',
            classification: 'breaking',
            paramLocation: 'header',
            oldConstraints: { maxLength: 36 },
            newConstraints: { maxLength: 32 },
            details: 'maxLength 36 → 32',
          },
          {
            kind: 'param-constraints-changed',
            paramName: 'session',
            classification: 'breaking',
            paramLocation: 'cookie',
            oldConstraints: { pattern: '^sig_' },
            newConstraints: { pattern: '^sg_' },
            details: "pattern '^sig_' → '^sg_'",
          },
        ]);
        const receivedEntry = {
          kind: 'param-constraints-changed',
          paramName: 'X-Signature',
          classification: 'additive',
          paramLocation: 'header',
          oldConstraints: { pattern: '^sig_' },
          newConstraints: { pattern: '^sg_' },
          details: "pattern '^sig_' → '^sg_'",
        };
        expect(report.changes.filter((c) => c.kind === 'callback-modified')).toMatchObject([
          {
            kind: 'callback-modified',
            name: 'adopted',
            serviceName: 'Pets',
            operationName: 'getPet',
            paramChanges: [receivedEntry],
            classification: 'additive',
          },
        ]);
        expect(report.changes.filter((c) => c.kind === 'webhook-modified')).toMatchObject([
          { kind: 'webhook-modified', name: 'petAdopted', paramChanges: [receivedEntry], classification: 'additive' },
        ]);
        // The loosening direction: additive everywhere but the rewritten patterns on the operation.
        expect(paramChangesOf(diffSpecs(newSpec, oldSpec).changes, 'getPet')?.map((c) => c.classification)).toEqual([
          'breaking',
          'additive',
          'additive',
          'breaking',
        ]);
        expect(report.behaviorChanges).toEqual([]);
      });

      it(`reports a response header's limits additive either way, under its status code (OpenAPI ${openapi})`, async () => {
        const doc = (pattern: string, maxItems: number) =>
          petsDoc(
            openapi,
            { Pet: petWith({}) },
            {
              getPet: {
                responses: {
                  '200': {
                    description: 'ok',
                    headers: {
                      'X-Request-Id': { schema: { type: 'string', pattern } },
                      'X-Tags': { schema: { type: 'array', maxItems, items: { type: 'string', pattern } } },
                    },
                    ...jsonBody(petRef),
                  },
                },
              },
            },
          );
        const oldSpec = await parse('old', doc('^req_', 10));
        const newSpec = await parse('new', doc('^rq_', 5));
        const headerChanges = (changes: Change[]) => {
          const change = changes.find((c) => c.kind === 'operation-modified');
          return change?.kind === 'operation-modified' ? change.responseHeaderChanges : undefined;
        };
        expect(headerChanges(diffSpecs(oldSpec, newSpec).changes)).toEqual([
          {
            kind: 'header-constraints-changed',
            headerName: 'X-Request-Id',
            statusCode: 200,
            classification: 'additive',
            oldConstraints: { pattern: '^req_' },
            newConstraints: { pattern: '^rq_' },
            details: "pattern '^req_' → '^rq_'",
          },
          {
            kind: 'header-constraints-changed',
            headerName: 'X-Tags',
            statusCode: 200,
            classification: 'additive',
            oldConstraints: { maxItems: 10 },
            newConstraints: { maxItems: 5 },
            details: "maxItems 10 → 5; items.pattern '^req_' → '^rq_'",
          },
        ]);
        expect(headerChanges(diffSpecs(newSpec, oldSpec).changes)).toMatchObject([
          { headerName: 'X-Request-Id', classification: 'additive' },
          {
            headerName: 'X-Tags',
            classification: 'additive',
            details: "maxItems 5 → 10; items.pattern '^rq_' → '^req_'",
          },
        ]);
        expect(await exitCodeOf(doc('^req_', 10), doc('^rq_', 5))).toBe(1);
      });

      it(`reports a list envelope companion's limits additive either way, as on a response-only model (OpenAPI ${openapi})`, async () => {
        const doc = (minimum: number) => ({
          openapi,
          info: { title: 'Pets', version: '1' },
          paths: {
            '/pets': {
              get: {
                operationId: 'listPets',
                parameters: [{ name: 'after', in: 'query', schema: { type: 'string' } }],
                responses: {
                  '200': {
                    description: 'OK',
                    ...jsonBody({
                      type: 'object',
                      properties: {
                        data: { type: 'array', items: { type: 'string' } },
                        has_more: { type: 'boolean' },
                        total_count: { type: 'integer', minimum },
                      },
                    }),
                  },
                },
              },
            },
          },
        });
        const oldSpec = await parse('old', doc(0));
        const newSpec = await parse('new', doc(1));
        expect(oldSpec.services[0].operations[0].pagination?.envelopeFields?.map((f) => f.name)).toEqual([
          'has_more',
          'total_count',
        ]);
        const envelope = (changes: Change[]) => {
          const change = changes.find((c) => c.kind === 'operation-modified');
          return change?.kind === 'operation-modified'
            ? { entries: change.envelopeFieldChanges, classification: change.classification }
            : undefined;
        };
        expect(envelope(diffSpecs(oldSpec, newSpec).changes)).toEqual({
          entries: [
            {
              kind: 'field-constraints-changed',
              fieldName: 'total_count',
              classification: 'additive',
              oldConstraints: { minimum: 0 },
              newConstraints: { minimum: 1 },
              details: 'minimum 0 → 1; tightened on a response-only model',
            },
          ],
          classification: 'additive',
        });
        expect(envelope(diffSpecs(newSpec, oldSpec).changes)).toMatchObject({
          entries: [{ classification: 'additive', details: 'minimum 1 → 0' }],
          classification: 'additive',
        });
        expect(await exitCodeOf(doc(0), doc(1))).toBe(1);
      });

      it(`softens a tightened limit on a response-only model and keeps it breaking on a both-facing one (OpenAPI ${openapi})`, async () => {
        const doc = (maxLength: number) =>
          petsDoc(openapi, {
            Pet: petWith({ name: { type: 'string', maxLength } }),
            Owner: { type: 'object', properties: { name: { type: 'string', maxLength } } },
          });
        const report = diffSpecs(await parse('old', doc(100)), await parse('new', doc(10)));
        expect(fieldChangesOf(report.changes, 'Pet')).toEqual([
          {
            kind: 'field-constraints-changed',
            fieldName: 'name',
            classification: 'breaking',
            oldConstraints: { maxLength: 100 },
            newConstraints: { maxLength: 10 },
            details: 'maxLength 100 → 10',
          },
        ]);
        expect(fieldChangesOf(report.changes, 'Owner')).toEqual([
          {
            kind: 'field-constraints-changed',
            fieldName: 'name',
            classification: 'additive',
            oldConstraints: { maxLength: 100 },
            newConstraints: { maxLength: 10 },
            details: 'maxLength 100 → 10; tightened on a response-only model',
          },
        ]);
        const ownerOnly = (maxLength: number) =>
          petsDoc(openapi, {
            Pet: petWith({}),
            Owner: { type: 'object', properties: { name: { type: 'string', maxLength } } },
          });
        expect(await exitCodeOf(ownerOnly(100), ownerOnly(10))).toBe(1);
        expect(await exitCodeOf(ownerOnly(10), ownerOnly(100))).toBe(1);
      });

      it(`reports the model's own keywords as constraintsChanged on the model-modified change (OpenAPI ${openapi})`, async () => {
        const doc = (minProperties: number, dependentRequired?: Record<string, string[]>) =>
          petsDoc(openapi, {
            Pet: petWith(
              { name: { type: 'string' }, owner: { type: 'string' } },
              {
                minProperties,
                ...(dependentRequired ? { dependentRequired } : {}),
              },
            ),
          });
        const report = diffSpecs(
          await parse('old', doc(1, { name: ['id'] })),
          await parse('new', doc(2, { name: ['owner', 'id'] })),
        );
        expect(report.changes).toEqual([
          {
            kind: 'model-modified',
            name: 'Pet',
            fieldChanges: [],
            deprecatedChanged: false,
            constraintsChanged: true,
            oldConstraints: { minProperties: 1, dependentRequired: { name: ['id'] } },
            newConstraints: { minProperties: 2, dependentRequired: { name: ['owner', 'id'] } },
            details: 'minProperties 1 → 2; dependentRequired {"name":["id"]} → {"name":["id","owner"]}',
            classification: 'breaking',
          },
        ]);
        expect(report.summary).toMatchObject({ modified: 1, breaking: 1 });
        // Narrowed: additive. Reordered: no change.
        expect(
          diffSpecs(await parse('old', doc(2, { name: ['owner', 'id'] })), await parse('new', doc(1, { name: ['id'] })))
            .changes,
        ).toMatchObject([{ kind: 'model-modified', constraintsChanged: true, classification: 'additive' }]);
        expect(
          diffSpecs(
            await parse('old', doc(1, { name: ['owner', 'id'] })),
            await parse('new', doc(1, { name: ['id', 'owner'] })),
          ).changes,
        ).toEqual([]);
        expect(await exitCodeOf(doc(1), doc(2))).toBe(2);
        expect(await exitCodeOf(doc(2), doc(1))).toBe(1);
      });

      it(`reports a named union's kept variant whose limits moved as variant-constraints-changed (OpenAPI ${openapi})`, async () => {
        const doc = (pattern: string, minimum: number) =>
          petsDoc(openapi, {
            Pet: petWith({ shape: { $ref: '#/components/schemas/Shape' } }),
            Shape: {
              oneOf: [
                { type: 'string', pattern },
                { type: 'integer', minimum },
              ],
            },
          });
        const oldSpec = await parse('old', doc('^sh_', 0));
        const newSpec = await parse('new', doc('^s_', 1));
        expect(oldSpec.models.find((m) => m.name === 'Shape')?.variants).toEqual([
          { kind: 'primitive', type: 'string', constraints: { pattern: '^sh_' } },
          { kind: 'primitive', type: 'integer', constraints: { minimum: 0 } },
        ]);
        expect(diffSpecs(oldSpec, newSpec).changes).toEqual([
          {
            kind: 'model-modified',
            name: 'Shape',
            fieldChanges: [],
            variantChanges: [
              {
                kind: 'variant-constraints-changed',
                variant: 'string',
                classification: 'breaking',
                oldConstraints: { pattern: '^sh_' },
                newConstraints: { pattern: '^s_' },
                details: "pattern '^sh_' → '^s_'",
              },
              {
                kind: 'variant-constraints-changed',
                variant: 'integer',
                classification: 'breaking',
                oldConstraints: { minimum: 0 },
                newConstraints: { minimum: 1 },
                details: 'minimum 0 → 1',
              },
            ],
            deprecatedChanged: false,
            classification: 'breaking',
          },
        ]);
        expect(diffSpecs(newSpec, oldSpec).changes).toMatchObject([
          {
            variantChanges: [
              { variant: 'string', classification: 'breaking' },
              { variant: 'integer', classification: 'additive', details: 'minimum 1 → 0' },
            ],
          },
        ]);
        // Reordered variants are the same union.
        const reordered = petsDoc(openapi, {
          Pet: petWith({ shape: { $ref: '#/components/schemas/Shape' } }),
          Shape: {
            oneOf: [
              { type: 'integer', minimum: 0 },
              { type: 'string', pattern: '^sh_' },
            ],
          },
        });
        expect(diffSpecs(oldSpec, await parse('reordered', reordered)).changes).toEqual([]);
      });

      it(`reports a limit beside a type or format change, not instead of it (OpenAPI ${openapi})`, async () => {
        const doc = (schemas: Record<string, unknown>) => petsDoc(openapi, { Pet: petWith(schemas) });
        const retyped = diffSpecs(
          await parse('old', doc({ name: { type: 'string', maxLength: 100 } })),
          await parse('new', doc({ name: { type: 'integer', maximum: 10 } })),
        );
        expect(fieldChangesOf(retyped.changes, 'Pet')).toEqual([
          { kind: 'field-type-changed', fieldName: 'name', classification: 'breaking', details: 'type changed' },
          {
            kind: 'field-constraints-changed',
            fieldName: 'name',
            classification: 'breaking',
            oldConstraints: { maxLength: 100 },
            newConstraints: { maximum: 10 },
            details: 'maximum <unset> → 10; maxLength 100 → <unset>',
          },
        ]);
        const reformatted = diffSpecs(
          await parse('old', doc({ name: { type: 'string', pattern: '^a' } })),
          await parse('new', doc({ name: { type: 'string', format: 'email' } })),
        );
        expect(fieldChangesOf(reformatted.changes, 'Pet')).toEqual([
          {
            kind: 'field-format-changed',
            fieldName: 'name',
            classification: 'additive',
            details: 'format <unset> → email',
          },
          {
            kind: 'field-constraints-changed',
            fieldName: 'name',
            classification: 'additive',
            oldConstraints: { pattern: '^a' },
            details: "pattern '^a' → <unset>",
          },
        ]);
      });

      it(`reports a limit read through a \`$ref\` to a primitive component on every site that references it (OpenAPI ${openapi})`, async () => {
        const doc = (pattern: string) =>
          petsDoc(
            openapi,
            { Pet: petWith({ id: { $ref: '#/components/schemas/PetId' } }), PetId: { type: 'string', pattern } },
            {
              getPet: {
                parameters: [
                  { name: 'petId', in: 'path', required: true, schema: { $ref: '#/components/schemas/PetId' } },
                ],
              },
            },
          );
        const report = diffSpecs(await parse('old', doc('^pet_')), await parse('new', doc('^pt_')));
        expect(report.changes.map((c) => c.kind)).toEqual(['model-modified', 'operation-modified']);
        expect(fieldChangesOf(report.changes, 'Pet')).toEqual([
          {
            kind: 'field-constraints-changed',
            fieldName: 'id',
            classification: 'breaking',
            oldConstraints: { pattern: '^pet_' },
            newConstraints: { pattern: '^pt_' },
            details: "pattern '^pet_' → '^pt_'",
          },
        ]);
        expect(paramChangesOf(report.changes, 'getPet')).toMatchObject([
          { kind: 'param-constraints-changed', paramName: 'petId', paramLocation: 'path', classification: 'breaking' },
        ]);
      });

      it(`prints the keywords in one order whatever order the document wrote them, and uniqueItems as added or removed (OpenAPI ${openapi})`, async () => {
        const doc = (tags: Record<string, unknown>) =>
          petsDoc(openapi, { Pet: petWith({ tags: { type: 'array', items: { type: 'string' }, ...tags } }) });
        const entry = async (before: Record<string, unknown>, after: Record<string, unknown>) =>
          fieldChangesOf(diffSpecs(await parse('old', doc(before)), await parse('new', doc(after))).changes, 'Pet');
        expect(await entry({ minItems: 1, maxItems: 10 }, { maxItems: 5, minItems: 2 })).toMatchObject([
          { details: 'minItems 1 → 2; maxItems 10 → 5', classification: 'breaking' },
        ]);
        expect(await entry({ maxItems: 10, minItems: 1 }, { minItems: 2, maxItems: 5 })).toMatchObject([
          { details: 'minItems 1 → 2; maxItems 10 → 5', classification: 'breaking' },
        ]);
        // The same keywords in another order: no change.
        expect(await entry({ minItems: 1, maxItems: 10 }, { maxItems: 10, minItems: 1 })).toBeUndefined();
        expect(await entry({}, { uniqueItems: true })).toMatchObject([
          { details: 'uniqueItems <unset> → true', classification: 'breaking', newConstraints: { uniqueItems: true } },
        ]);
        expect(await entry({ uniqueItems: true }, {})).toMatchObject([
          { details: 'uniqueItems true → <unset>', classification: 'additive' },
        ]);
        // `uniqueItems: false` restates the default, which the parser drops.
        expect(await entry({ uniqueItems: true }, { uniqueItems: false })).toMatchObject([
          { details: 'uniqueItems true → <unset>', classification: 'additive' },
        ]);
      });
    }

    it('reads the 3.0 boolean exclusiveMinimum as the 3.1 bound, so turning it on is a tightened bound', async () => {
      const doc30 = (limit: Record<string, unknown>) =>
        petsDoc(
          '3.0.3',
          { Pet: petWith({}) },
          { getPet: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', ...limit } }] } },
        );
      const doc31 = (limit: Record<string, unknown>) =>
        petsDoc(
          '3.1.0',
          { Pet: petWith({}) },
          { getPet: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', ...limit } }] } },
        );
      const expected = [
        {
          kind: 'param-constraints-changed',
          paramName: 'limit',
          classification: 'breaking',
          paramLocation: 'query',
          oldConstraints: { minimum: 0 },
          newConstraints: { exclusiveMinimum: 0 },
          details: 'minimum 0 → <unset>; exclusiveMinimum <unset> → 0',
        },
      ];
      expect(
        paramChangesOf(
          diffSpecs(
            await parse('old', doc30({ minimum: 0 })),
            await parse('new', doc30({ minimum: 0, exclusiveMinimum: true })),
          ).changes,
          'getPet',
        ),
      ).toEqual(expected);
      expect(
        paramChangesOf(
          diffSpecs(await parse('old', doc31({ minimum: 0 })), await parse('new', doc31({ exclusiveMinimum: 0 })))
            .changes,
          'getPet',
        ),
      ).toEqual(expected);
      // `exclusiveMinimum: false` restates the default.
      expect(
        diffSpecs(
          await parse('old', doc30({ minimum: 0 })),
          await parse('new', doc30({ minimum: 0, exclusiveMinimum: false })),
        ).changes,
      ).toEqual([]);
    });
  });

  describe('hand-built IR', () => {
    const string = (constraints?: Constraints): TypeRef => ({
      kind: 'primitive',
      type: 'string',
      ...(constraints ? { constraints } : {}),
    });
    const listPets = (over: Partial<Operation>): Operation => ({
      name: 'listPets',
      httpMethod: 'get',
      path: '/pets',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: string(),
      errors: [],
      injectIdempotencyKey: false,
      ...over,
    });

    it('reports an operation parameter whose own constraints alone moved (its type carrying none)', () => {
      const before = listPets({
        queryParams: [{ name: 'q', type: string(), required: false, constraints: { minLength: 1 } }],
      });
      const after = listPets({
        queryParams: [{ name: 'q', type: string(), required: false, constraints: { minLength: 3 } }],
      });
      expect(diffOperations('Pets', [before], [after])).toMatchObject([
        {
          kind: 'operation-modified',
          paramChanges: [
            {
              kind: 'param-constraints-changed',
              paramName: 'q',
              paramLocation: 'query',
              classification: 'breaking',
              oldConstraints: { minLength: 1 },
              newConstraints: { minLength: 3 },
              details: 'minLength 1 → 3',
            },
          ],
          classification: 'breaking',
        },
      ]);
      expect(diffOperations('Pets', [after], [before])).toMatchObject([
        { paramChanges: [{ classification: 'additive', details: 'minLength 3 → 1' }], classification: 'additive' },
      ]);
    });

    it("reports a webhook parameter's limits additive either way, from the receiver's side", () => {
      const petAdopted = (pattern: string): Webhook => ({
        name: 'petAdopted',
        httpMethod: 'post',
        headerParams: [{ name: 'X-Signature', type: string({ pattern }), required: true, constraints: { pattern } }],
        queryParams: [],
        requestBody: string(),
        responses: [{ statusCode: 200 }],
      });
      for (const [before, after] of [
        ['^sig_', '^sg_'],
        ['^sg_', '^sig_'],
      ]) {
        expect(diffWebhooks([petAdopted(before)], [petAdopted(after)])).toEqual([
          {
            kind: 'webhook-modified',
            name: 'petAdopted',
            httpMethod: 'post',
            paramChanges: [
              {
                kind: 'param-constraints-changed',
                paramName: 'X-Signature',
                classification: 'additive',
                paramLocation: 'header',
                oldConstraints: { pattern: before },
                newConstraints: { pattern: after },
                details: `pattern '${before}' → '${after}'`,
              },
            ],
            requestBodyChanged: false,
            responsesChanged: false,
            deprecatedChanged: false,
            securityChanged: false,
            tagsChanged: false,
            classification: 'additive',
          },
        ]);
      }
    });

    it('keeps an inline union that gained a variant additive while reporting its kept variant’s limits beside it', () => {
      const union = (variants: TypeRef[]): TypeRef => ({ kind: 'union', variants, compositionKind: 'oneOf' });
      const pet = (ref: TypeRef): Model => ({ name: 'Pet', fields: [{ name: 'ref', type: ref, required: false }] });
      const integer: TypeRef = { kind: 'primitive', type: 'integer' };
      const boolean: TypeRef = { kind: 'primitive', type: 'boolean' };
      expect(
        diffModels(
          [pet(union([string({ pattern: '^a' }), integer]))],
          [pet(union([string({ pattern: '^b' }), integer, boolean]))],
        ),
      ).toEqual([
        {
          kind: 'model-modified',
          name: 'Pet',
          fieldChanges: [
            {
              kind: 'field-type-changed',
              fieldName: 'ref',
              classification: 'additive',
              details: 'variant boolean added',
            },
            {
              kind: 'field-constraints-changed',
              fieldName: 'ref',
              classification: 'breaking',
              details: "variants[0].pattern '^a' → '^b'",
            },
          ],
          deprecatedChanged: false,
          classification: 'breaking',
        },
      ]);
    });

    it('reports a model whose only change is its own limits, on either direction', () => {
      const pet = (constraints?: Constraints): Model => ({
        name: 'Pet',
        fields: [],
        ...(constraints ? { constraints } : {}),
      });
      expect(
        diffModels([pet({ maxProperties: 10 })], [pet({ maxProperties: 5 })], new Map([['Pet', 'request' as const]])),
      ).toEqual([
        {
          kind: 'model-modified',
          name: 'Pet',
          fieldChanges: [],
          deprecatedChanged: false,
          constraintsChanged: true,
          oldConstraints: { maxProperties: 10 },
          newConstraints: { maxProperties: 5 },
          details: 'maxProperties 10 → 5',
          classification: 'breaking',
        },
      ]);
      expect(
        diffModels([pet({ maxProperties: 10 })], [pet({ maxProperties: 5 })], new Map([['Pet', 'response' as const]])),
      ).toMatchObject([
        {
          constraintsChanged: true,
          details: 'maxProperties 10 → 5; tightened on a response-only model',
          classification: 'additive',
        },
      ]);
      expect(diffModels([pet({ maxProperties: 10 })], [pet()])).toMatchObject([
        {
          constraintsChanged: true,
          oldConstraints: { maxProperties: 10 },
          details: 'maxProperties 10 → <unset>',
          classification: 'additive',
        },
      ]);
      expect(diffModels([pet()], [pet()])).toEqual([]);
    });
  });

  describe('#659 review round 6 (Greptile, after the wave-seven base merge) — a literal admits one value', () => {
    const literal = (value: string | number | boolean | null, constraints?: Constraints): TypeRef => ({
      kind: 'literal',
      value,
      ...(constraints ? { constraints } : {}),
    });
    const site = (type: TypeRef) => ({ type });
    const tightened = (before: TypeRef, after: TypeRef): boolean | undefined =>
      constraintsShift(site(before), site(after))?.tightened;

    it('tightens only when the new limits reject the literal the old admitted, reporting the change as written', () => {
      // The review's document.
      expect(constraintsShift(site(literal('abc', { maxLength: 5 })), site(literal('abc', { maxLength: 3 })))).toEqual({
        oldConstraints: { maxLength: 5 },
        newConstraints: { maxLength: 3 },
        details: 'maxLength 5 → 3',
        tightened: false,
      });
      expect(tightened(literal('abc', { maxLength: 5 }), literal('abc', { maxLength: 2 }))).toBe(true);
      expect(tightened(literal('abc'), literal('abc', { minLength: 3 }))).toBe(false);
      expect(tightened(literal('abc'), literal('abc', { minLength: 4 }))).toBe(true);
      // Length in code points: two astral characters are two, not four.
      expect(tightened(literal('😀😀'), literal('😀😀', { maxLength: 2 }))).toBe(false);
      expect(tightened(literal('😀😀'), literal('😀😀', { maxLength: 1 }))).toBe(true);
      // A limit the old document already failed: nothing was admitted, so nothing is rejected now.
      expect(tightened(literal('abc', { maxLength: 2 }), literal('abc', { maxLength: 1 }))).toBe(false);
      // A number literal against its bounds and an integer multiple.
      expect(tightened(literal(10, { maximum: 20 }), literal(10, { maximum: 10 }))).toBe(false);
      expect(tightened(literal(10, { maximum: 20 }), literal(10, { exclusiveMaximum: 10 }))).toBe(true);
      expect(tightened(literal(10), literal(10, { minimum: 10, multipleOf: 5 }))).toBe(false);
      expect(tightened(literal(10), literal(10, { multipleOf: 3 }))).toBe(true);
      // A pattern, or a multiple the differ cannot evaluate exactly, is judged as on any string or number.
      expect(tightened(literal('abc'), literal('abc', { pattern: '^a' }))).toBe(true);
      expect(tightened(literal('abc', { pattern: '^a' }), literal('abc'))).toBe(false);
      expect(tightened(literal(0.3), literal(0.3, { multipleOf: 0.1 }))).toBe(true);
      expect(tightened(literal(0.3, { multipleOf: 0.1 }), literal(0.3))).toBe(false);
      // A boolean literal: no keyword constrains it.
      expect(tightened(literal(true), literal(true, { maxLength: 1 }))).toBe(false);
      // Under a nullable wrapper too.
      expect(
        tightened({ kind: 'nullable', inner: literal('abc', { maxLength: 5 }) }, literal('abc', { maxLength: 3 })),
      ).toBe(false);
    });

    it('judges an enum reference the IR carries the values of member by member', () => {
      const kind = (constraints?: Constraints) => ({
        type: { kind: 'enum', name: 'Kind', values: ['a', 'bb'] } as TypeRef,
        ...(constraints ? { constraints } : {}),
      });
      expect(constraintsShift(kind({ maxLength: 5 }), kind({ maxLength: 2 }))).toMatchObject({ tightened: false });
      expect(constraintsShift(kind({ maxLength: 5 }), kind({ maxLength: 1 }))).toMatchObject({ tightened: true });
      expect(constraintsShift(kind(), kind({ minLength: 1 }))).toMatchObject({ tightened: false });
      // Without the values, an enum reference is judged keyword by keyword.
      const unknown = (constraints?: Constraints) => ({
        type: { kind: 'enum', name: 'Kind' } as TypeRef,
        ...(constraints ? { constraints } : {}),
      });
      expect(constraintsShift(unknown({ maxLength: 5 }), unknown({ maxLength: 2 }))).toMatchObject({ tightened: true });
    });

    for (const openapi of ONE_OPENAPI_VERSION) {
      it(`exits 1 for a limit a const or single-member enum still satisfies, 2 for one it fails, on a field and a parameter (OpenAPI ${openapi})`, async () => {
        for (const [form, pin] of [
          ['const', { const: 'abc' }],
          ['enum', { enum: ['abc'] }],
        ] as const) {
          const doc = (maxLength: number) =>
            petsDoc(
              openapi,
              { Pet: petWith({ kind: { type: 'string', ...pin, maxLength } }) },
              {
                getPet: { parameters: [{ name: 'kind', in: 'query', schema: { type: 'string', ...pin, maxLength } }] },
              },
            );
          const oldSpec = await parse('old', doc(5));
          expect(
            oldSpec.models.find((m) => m.name === 'Pet')?.fields.find((f) => f.name === 'kind')?.type,
            form,
          ).toMatchObject({
            kind: 'literal',
            value: 'abc',
          });
          const report = diffSpecs(oldSpec, await parse('new', doc(3)));
          expect(fieldChangesOf(report.changes, 'Pet'), form).toEqual([
            {
              kind: 'field-constraints-changed',
              fieldName: 'kind',
              classification: 'additive',
              oldConstraints: { maxLength: 5 },
              newConstraints: { maxLength: 3 },
              details: 'maxLength 5 → 3',
            },
          ]);
          expect(paramChangesOf(report.changes, 'getPet'), form).toMatchObject([
            {
              kind: 'param-constraints-changed',
              paramName: 'kind',
              classification: 'additive',
              details: 'maxLength 5 → 3',
            },
          ]);
          expect(report.summary, form).toMatchObject({ breaking: 0, additive: 2 });
          expect(await exitCodeOf(doc(5), doc(3)), form).toBe(1);
          expect(await exitCodeOf(doc(3), doc(5)), form).toBe(1);
          // The limit rejects the literal: breaking.
          expect(await exitCodeOf(doc(5), doc(2)), form).toBe(2);
          expect(await exitCodeOf(doc(2), doc(5)), form).toBe(1);
        }
      });
    }
  });

  describe('#659 review round 7 (Greptile, after the merge onto main) — a value the old enum never listed', () => {
    const kind = (values: Array<string | number>, constraints?: Constraints) => ({
      type: { kind: 'enum', name: 'Kind', values } as TypeRef,
      ...(constraints ? { constraints } : {}),
    });
    const literal = (value: string | number, constraints?: Constraints) => ({
      type: { kind: 'literal', value } as TypeRef,
      ...(constraints ? { constraints } : {}),
    });

    it('judges only the values both enums list, so one the new enum adds tightens nothing', () => {
      // The review's document: `'cccc'` fits the old limit and fails the new
      // one, but the old enum never listed it; `'a'` and `'bb'` still fit.
      expect(
        constraintsShift(kind(['a', 'bb'], { maxLength: 5 }), kind(['a', 'bb', 'cccc'], { maxLength: 3 })),
      ).toEqual({
        oldConstraints: { maxLength: 5 },
        newConstraints: { maxLength: 3 },
        details: 'maxLength 5 → 3',
        tightened: false,
      });
      // A value both list that the new limit rejects still tightens.
      expect(
        constraintsShift(kind(['a', 'bbbb'], { maxLength: 5 }), kind(['a', 'bbbb', 'cc'], { maxLength: 3 })),
      ).toMatchObject({ tightened: true });
      // A value the new enum drops is the enum change's to report, not the limit's.
      expect(constraintsShift(kind(['a', 'bbbb'], { maxLength: 5 }), kind(['a'], { maxLength: 3 }))).toMatchObject({
        tightened: false,
      });
      // Numbers alike: `50` is new, `5` still fits.
      expect(constraintsShift(kind([5], { maximum: 100 }), kind([5, 50], { maximum: 10 }))).toMatchObject({
        tightened: false,
      });
      expect(constraintsShift(kind([5, 50], { maximum: 100 }), kind([5, 50], { maximum: 10 }))).toMatchObject({
        tightened: true,
      });
      // A literal become an enum, and an enum become a literal, by the value they share.
      expect(constraintsShift(literal('a', { maxLength: 5 }), kind(['a', 'cccc'], { maxLength: 3 }))).toMatchObject({
        tightened: false,
      });
      expect(constraintsShift(kind(['a', 'cccc'], { maxLength: 5 }), literal('cccc', { maxLength: 3 }))).toMatchObject({
        tightened: true,
      });
      // An old type whose values the IR does not carry: every value the new enum lists is judged, as before.
      expect(
        constraintsShift(
          { type: { kind: 'enum', name: 'Kind' } as TypeRef, constraints: { maxLength: 5 } },
          kind(['a', 'bb', 'cccc'], { maxLength: 3 }),
        ),
      ).toMatchObject({ tightened: true });
    });

    for (const openapi of ONE_OPENAPI_VERSION) {
      it(`exits as the enum change alone does when the limit only rejects the value it adds (OpenAPI ${openapi})`, async () => {
        const doc = (values: string[], maxLength: number) =>
          petsDoc(
            openapi,
            { Pet: petWith({ name: { type: 'string' } }) },
            {
              getPet: {
                parameters: [{ name: 'kind', in: 'query', schema: { type: 'string', enum: values, maxLength } }],
              },
            },
          );
        const oldSpec = await parse('old', doc(['a', 'bb'], 5));
        const report = diffSpecs(oldSpec, await parse('new', doc(['a', 'bb', 'cccc'], 3)));
        expect(
          paramChangesOf(report.changes, 'getPet')?.filter((change) => change.kind === 'param-constraints-changed'),
        ).toMatchObject([{ paramName: 'kind', classification: 'additive', details: 'maxLength 5 → 3' }]);
        // The limit change adds nothing to what adding the value alone exits with.
        const enumOnly = await exitCodeOf(doc(['a', 'bb'], 5), doc(['a', 'bb', 'cccc'], 5));
        expect(await exitCodeOf(doc(['a', 'bb'], 5), doc(['a', 'bb', 'cccc'], 3))).toBe(enumOnly);
        // A value both list that the new limit rejects is breaking.
        expect(await exitCodeOf(doc(['a', 'bbbb'], 5), doc(['a', 'bbbb', 'cc'], 3))).toBe(2);
      });
    }
  });

  describe('#659 review round 5 (Greptile, after the wave-two base merge)', () => {
    const integer = (constraints?: Constraints): TypeRef => ({
      kind: 'primitive',
      type: 'integer',
      ...(constraints ? { constraints } : {}),
    });
    const string: TypeRef = { kind: 'primitive', type: 'string' };
    const site = (type: TypeRef, constraints?: Constraints) => ({ type, ...(constraints ? { constraints } : {}) });
    const BIG = 9007199254740992; // 2^53: `BIG + 1 === BIG`

    it('reads only the keywords that can constrain the type, so a maxLength on an integer tightens nothing', () => {
      expect(readLimits({ maxLength: 5, minimum: 1 }, integer())).toEqual({ minimum: 1 });
      expect(readLimits({ maxLength: 5, minimum: 1 }, string)).toEqual({ maxLength: 5 });
      expect(readLimits({ maxLength: 5, minItems: 1, pattern: '^a' }, { kind: 'array', items: string })).toEqual({
        minItems: 1,
      });
      expect(readLimits({ maxItems: 5, minProperties: 1 }, { kind: 'map', valueType: string })).toEqual({
        minProperties: 1,
      });
      expect(readLimits({ maxLength: 5 }, { kind: 'primitive', type: 'boolean' })).toEqual({});
      expect(readLimits({ maxLength: 5, minimum: 1 }, { kind: 'literal', value: 'x' })).toEqual({ maxLength: 5 });
      expect(readLimits({ maxLength: 5, minimum: 1 }, { kind: 'literal', value: 3 })).toEqual({ minimum: 1 });
      // A union's by every variant's; a type the differ cannot read admits every keyword.
      expect(
        readLimits({ maxLength: 5, minimum: 1, minItems: 2 }, { kind: 'union', variants: [string, integer()] }),
      ).toEqual({
        maxLength: 5,
        minimum: 1,
      });
      const unreadable: Array<TypeRef | undefined> = [
        { kind: 'primitive', type: 'unknown' },
        { kind: 'model', name: 'Pet' },
        { kind: 'enum', name: 'Kind' },
        { kind: 'union', variants: [string, { kind: 'model', name: 'Pet' }] },
        undefined,
      ];
      for (const type of unreadable) {
        expect(readLimits({ maxLength: 5, minimum: 1 }, type), JSON.stringify(type)).toEqual({
          maxLength: 5,
          minimum: 1,
        });
      }
      // Under a nullable wrapper, and with the integer bounds made inclusive after.
      expect(readLimits({ maxLength: 5, exclusiveMinimum: 0 }, { kind: 'nullable', inner: integer() })).toEqual({
        minimum: 1,
      });
      expect(readLimits(undefined, integer())).toBeUndefined();
    });

    it('reports a keyword added on a type it cannot constrain as written, but additive', () => {
      expect(constraintsShift(site(integer(), {}), site(integer(), { maxLength: 5 }))).toEqual({
        oldConstraints: {},
        newConstraints: { maxLength: 5 },
        details: 'maxLength <unset> → 5',
        tightened: false,
      });
      expect(constraintsShift(site(integer(), { maxLength: 5 }), site(integer(), { maxLength: 3 }))).toMatchObject({
        tightened: false,
      });
      expect(constraintsShift(site(string), site(string, { minimum: 1 }))).toMatchObject({ tightened: false });
      // A keyword that does apply still tightens.
      expect(constraintsShift(site(integer(), {}), site(integer(), { maximum: 5 }))).toMatchObject({ tightened: true });
      expect(constraintsShift(site(string), site(string, { maxLength: 5 }))).toMatchObject({ tightened: true });
      expect(
        constraintsShift(site({ kind: 'model', name: 'Pet' }), site({ kind: 'model', name: 'Pet' }, { maxLength: 5 })),
      ).toMatchObject({
        tightened: true,
      });
    });

    it('keeps an exclusive integer bound as written when the neighbor is not a safe integer', () => {
      expect(integerBounds({ exclusiveMinimum: BIG }, integer())).toEqual({ exclusiveMinimum: BIG });
      expect(integerBounds({ exclusiveMaximum: -BIG }, integer())).toEqual({ exclusiveMaximum: -BIG });
      expect(integerBounds({ exclusiveMinimum: BIG - 1 }, integer())).toEqual({ exclusiveMinimum: BIG - 1 });
      expect(integerBounds({ exclusiveMinimum: BIG - 2 }, integer())).toEqual({ minimum: BIG - 1 });
      // `2^53 − 1` is exact, so an upper bound at 2^53 is still read; one two above it is not.
      expect(integerBounds({ exclusiveMaximum: BIG }, integer())).toEqual({ maximum: BIG - 1 });
      expect(integerBounds({ exclusiveMaximum: BIG + 2 }, integer())).toEqual({ exclusiveMaximum: BIG + 2 });
      expect(integerBounds({ exclusiveMaximum: BIG - 1 }, integer())).toEqual({ maximum: BIG - 2 });
      expect(integerBounds({ minimum: BIG, exclusiveMinimum: BIG }, integer())).toEqual({
        minimum: BIG,
        exclusiveMinimum: BIG,
      });
      // The review's rewrite: the new declaration rejects the value, so it is tightened; the reverse loosened.
      expect(constraintsShift(site(integer(), { minimum: BIG }), site(integer(), { exclusiveMinimum: BIG }))).toEqual({
        oldConstraints: { minimum: BIG },
        newConstraints: { exclusiveMinimum: BIG },
        details: `minimum ${BIG} → <unset>; exclusiveMinimum <unset> → ${BIG}`,
        tightened: true,
      });
      expect(
        constraintsShift(site(integer(), { exclusiveMinimum: BIG }), site(integer(), { minimum: BIG })),
      ).toMatchObject({
        tightened: false,
      });
      expect(
        constraintsShift(site(integer(), { maximum: -BIG }), site(integer(), { exclusiveMaximum: -BIG })),
      ).toMatchObject({
        tightened: true,
      });
      // Within the safe range the neighbor is still read.
      expect(
        constraintsShift(site(integer(), { exclusiveMinimum: BIG - 2 }), site(integer(), { minimum: BIG - 1 })),
      ).toMatchObject({
        tightened: false,
      });
    });

    for (const openapi of OPENAPI_VERSIONS) {
      it(`exits 1 for maxLength added to an integer parameter and 2 for a large bound made exclusive (OpenAPI ${openapi})`, async () => {
        const oas30 = openapi === '3.0.3';
        const limitDoc = (limit: Record<string, unknown>) =>
          petsDoc(
            openapi,
            { Pet: petWith({}) },
            { getPet: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', ...limit } }] } },
          );
        // (1) A keyword that cannot constrain an integer: reported as written, additive.
        const report = diffSpecs(await parse('old', limitDoc({})), await parse('new', limitDoc({ maxLength: 5 })));
        expect(paramChangesOf(report.changes, 'getPet')).toEqual([
          {
            kind: 'param-constraints-changed',
            paramName: 'limit',
            classification: 'additive',
            paramLocation: 'query',
            newConstraints: { maxLength: 5 },
            details: 'maxLength <unset> → 5',
          },
        ]);
        expect(await exitCodeOf(limitDoc({}), limitDoc({ maxLength: 5 }))).toBe(1);
        expect(await exitCodeOf(limitDoc({ maxLength: 5 }), limitDoc({}))).toBe(1);
        expect(await exitCodeOf(limitDoc({ maxLength: 5 }), limitDoc({ maxLength: 3 }))).toBe(1);
        // A keyword that does: breaking.
        expect(await exitCodeOf(limitDoc({}), limitDoc({ maximum: 5 }))).toBe(2);
        // The same `maxLength` on a string parameter is breaking.
        const stringDoc = (limit: Record<string, unknown>) =>
          petsDoc(
            openapi,
            { Pet: petWith({}) },
            { getPet: { parameters: [{ name: 'q', in: 'query', schema: { type: 'string', ...limit } }] } },
          );
        expect(await exitCodeOf(stringDoc({}), stringDoc({ maxLength: 5 }))).toBe(2);
        // (2) A bound at 2^53 made exclusive rejects it: breaking; the reverse additive.
        const exclusiveBig = oas30 ? { minimum: BIG, exclusiveMinimum: true } : { exclusiveMinimum: BIG };
        expect(
          paramChangesOf(
            diffSpecs(await parse('old', limitDoc({ minimum: BIG })), await parse('new', limitDoc(exclusiveBig)))
              .changes,
            'getPet',
          ),
        ).toEqual([
          {
            kind: 'param-constraints-changed',
            paramName: 'limit',
            classification: 'breaking',
            paramLocation: 'query',
            oldConstraints: { minimum: BIG },
            newConstraints: { exclusiveMinimum: BIG },
            details: `minimum ${BIG} → <unset>; exclusiveMinimum <unset> → ${BIG}`,
          },
        ]);
        expect(await exitCodeOf(limitDoc({ minimum: BIG }), limitDoc(exclusiveBig))).toBe(2);
        expect(await exitCodeOf(limitDoc(exclusiveBig), limitDoc({ minimum: BIG }))).toBe(1);
        // Within the safe range the rewrite still tightens nothing.
        const exclusiveSmall = oas30 ? { minimum: BIG - 2, exclusiveMinimum: true } : { exclusiveMinimum: BIG - 2 };
        expect(await exitCodeOf(limitDoc(exclusiveSmall), limitDoc({ minimum: BIG - 1 }))).toBe(1);
      });
    }
  });

  describe("#659 Michael's review — an exclusive integer bound and the inclusive one beside it admit the same values", () => {
    const integer = (constraints?: Constraints): TypeRef => ({
      kind: 'primitive',
      type: 'integer',
      ...(constraints ? { constraints } : {}),
    });
    const number = (constraints?: Constraints): TypeRef => ({
      kind: 'primitive',
      type: 'number',
      ...(constraints ? { constraints } : {}),
    });

    it('reads an integer site’s exclusive bounds as the inclusive ones beside them, and a number’s as written', () => {
      expect(integerBounds({ exclusiveMinimum: 0 }, integer())).toEqual({ minimum: 1 });
      expect(integerBounds({ exclusiveMaximum: 10 }, integer())).toEqual({ maximum: 9 });
      expect(integerBounds({ exclusiveMinimum: 0.5, exclusiveMaximum: 9.5 }, integer())).toEqual({
        minimum: 1,
        maximum: 9,
      });
      expect(integerBounds({ minimum: 0.5, maximum: 9.5 }, integer())).toEqual({ minimum: 1, maximum: 9 });
      // The stricter of a side's two wins.
      expect(integerBounds({ minimum: 5, exclusiveMinimum: 0 }, integer())).toEqual({ minimum: 5 });
      expect(integerBounds({ minimum: 0, exclusiveMinimum: 0 }, integer())).toEqual({ minimum: 1 });
      expect(integerBounds({ maximum: 5, exclusiveMaximum: 10 }, integer())).toEqual({ maximum: 5 });
      expect(integerBounds({ exclusiveMinimum: 0, pattern: '^a', multipleOf: 2 }, integer())).toEqual({
        minimum: 1,
        pattern: '^a',
        multipleOf: 2,
      });
      // Under a nullable wrapper too; a number, a union or a model as written.
      expect(integerBounds({ exclusiveMinimum: 0 }, { kind: 'nullable', inner: integer() })).toEqual({ minimum: 1 });
      expect(integerBounds({ exclusiveMinimum: 0 }, number())).toEqual({ exclusiveMinimum: 0 });
      expect(integerBounds({ exclusiveMinimum: 0 }, { kind: 'union', variants: [integer(), number()] })).toEqual({
        exclusiveMinimum: 0,
      });
      expect(integerBounds({ exclusiveMinimum: 0 }, undefined)).toEqual({ exclusiveMinimum: 0 });
      expect(integerBounds(undefined, integer())).toBeUndefined();
    });

    it('reports the rewrite as written, additive on an integer and tightened on a number', () => {
      const site = (type: TypeRef, constraints: Constraints) => ({ type, constraints });
      expect(constraintsShift(site(integer(), { exclusiveMinimum: 0 }), site(integer(), { minimum: 1 }))).toEqual({
        oldConstraints: { exclusiveMinimum: 0 },
        newConstraints: { minimum: 1 },
        details: 'minimum <unset> → 1; exclusiveMinimum 0 → <unset>',
        tightened: false,
      });
      expect(constraintsShift(site(integer(), { minimum: 1 }), site(integer(), { exclusiveMinimum: 0 }))).toMatchObject(
        {
          tightened: false,
        },
      );
      expect(
        constraintsShift(site(integer(), { maximum: 9 }), site(integer(), { exclusiveMaximum: 10 })),
      ).toMatchObject({
        details: 'maximum 9 → <unset>; exclusiveMaximum <unset> → 10',
        tightened: false,
      });
      // The bound really moved: tightened.
      expect(constraintsShift(site(integer(), { exclusiveMinimum: 0 }), site(integer(), { minimum: 2 }))).toMatchObject(
        {
          tightened: true,
        },
      );
      expect(constraintsShift(site(integer(), { maximum: 9 }), site(integer(), { exclusiveMaximum: 9 }))).toMatchObject(
        {
          tightened: true,
        },
      );
      // On a number `0 < x` admits `0.5` and `1 <= x` does not.
      expect(constraintsShift(site(number(), { exclusiveMinimum: 0 }), site(number(), { minimum: 1 }))).toMatchObject({
        tightened: true,
      });
      expect(constraintsShift(site(number(), { maximum: 9 }), site(number(), { exclusiveMaximum: 10 }))).toMatchObject({
        tightened: false,
      });
      // A header or a variant, whose type carries the limits, and an array's items read the same way.
      expect(
        constraintsShift({ type: integer({ exclusiveMinimum: 0 }) }, { type: integer({ minimum: 1 }) }),
      ).toMatchObject({
        tightened: false,
      });
      expect(
        constraintsShift(
          { type: { kind: 'array', items: integer({ exclusiveMinimum: 0 }) } },
          { type: { kind: 'array', items: integer({ minimum: 1 }) } },
        ),
      ).toEqual({ details: 'items.minimum <unset> → 1; items.exclusiveMinimum 0 → <unset>', tightened: false });
    });

    for (const openapi of OPENAPI_VERSIONS) {
      it(`exits 1 for his three rewrites on a query parameter and a request field, 2 when the bound really moves (OpenAPI ${openapi})`, async () => {
        const oas30 = openapi === '3.0.3';
        /** `GET /pets` (`listPets`) with the query parameter `page`, and `POST /pets` taking `Pet` whose `count` is typed the same way. */
        const doc = (type: string, limit: Record<string, unknown>) => ({
          openapi,
          info: { title: 'pets', version: '1' },
          paths: {
            '/pets': {
              get: {
                operationId: 'listPets',
                parameters: [{ name: 'page', in: 'query', schema: { type, ...limit } }],
                responses: { '200': { description: 'ok' } },
              },
              post: {
                operationId: 'createPet',
                requestBody: jsonBody(petRef),
                responses: { '201': { description: 'ok' } },
              },
            },
          },
          components: { schemas: { Pet: { type: 'object', properties: { count: { type, ...limit } } } } },
        });
        const exclusiveMin0 = oas30 ? { minimum: 0, exclusiveMinimum: true } : { exclusiveMinimum: 0 };
        const exclusiveMax10 = oas30 ? { maximum: 10, exclusiveMaximum: true } : { exclusiveMaximum: 10 };
        const exclusiveMax9 = oas30 ? { maximum: 9, exclusiveMaximum: true } : { exclusiveMaximum: 9 };

        // His repro: `page: { type: integer, exclusiveMinimum: 0 }` → `{ type: integer, minimum: 1 }`.
        const report = diffSpecs(
          await parse('old', doc('integer', exclusiveMin0)),
          await parse('new', doc('integer', { minimum: 1 })),
        );
        expect(paramChangesOf(report.changes, 'listPets')).toEqual([
          {
            kind: 'param-constraints-changed',
            paramName: 'page',
            classification: 'additive',
            paramLocation: 'query',
            oldConstraints: { exclusiveMinimum: 0 },
            newConstraints: { minimum: 1 },
            details: 'minimum <unset> → 1; exclusiveMinimum 0 → <unset>',
          },
        ]);
        expect(fieldChangesOf(report.changes, 'Pet')).toMatchObject([
          { kind: 'field-constraints-changed', fieldName: 'count', classification: 'additive' },
        ]);
        expect(report.summary).toMatchObject({ modified: 2, breaking: 0, additive: 2 });
        for (const [before, after] of [
          [exclusiveMin0, { minimum: 1 }],
          [{ maximum: 9 }, exclusiveMax10],
        ]) {
          expect(await exitCodeOf(doc('integer', before), doc('integer', after)), JSON.stringify(before)).toBe(1);
          expect(await exitCodeOf(doc('integer', after), doc('integer', before)), JSON.stringify(after)).toBe(1);
        }
        // Controls: the bound really moved.
        expect(await exitCodeOf(doc('integer', exclusiveMin0), doc('integer', { minimum: 2 }))).toBe(2);
        expect(await exitCodeOf(doc('integer', { maximum: 9 }), doc('integer', exclusiveMax9))).toBe(2);
        expect(
          await exitCodeOf(doc('integer', { minimum: 1 }), doc('integer', { minimum: 1, exclusiveMinimum: 1 })),
        ).toBe(2);
        // On a number the same rewrites keep their classification.
        expect(await exitCodeOf(doc('number', exclusiveMin0), doc('number', { minimum: 1 }))).toBe(2);
        expect(await exitCodeOf(doc('number', { minimum: 1 }), doc('number', exclusiveMin0))).toBe(1);
        expect(await exitCodeOf(doc('number', { maximum: 9 }), doc('number', exclusiveMax10))).toBe(1);
        expect(await exitCodeOf(doc('number', exclusiveMax10), doc('number', { maximum: 9 }))).toBe(2);
        // A fractional bound on an integer is rounded inward.
        if (!oas30) {
          expect(await exitCodeOf(doc('integer', { exclusiveMinimum: 0.5 }), doc('integer', { minimum: 1 }))).toBe(1);
          expect(await exitCodeOf(doc('integer', { minimum: 0.5 }), doc('integer', { minimum: 1 }))).toBe(1);
        }
      });
    }
  });

  describe('#659 review round 1 (Greptile)', () => {
    const string = (constraints?: Constraints): TypeRef => ({
      kind: 'primitive',
      type: 'string',
      ...(constraints ? { constraints } : {}),
    });
    const integer: TypeRef = { kind: 'primitive', type: 'integer' };
    const boolean: TypeRef = { kind: 'primitive', type: 'boolean' };
    const anyOf = (variants: TypeRef[]): TypeRef => ({ kind: 'union', variants, compositionKind: 'anyOf' });
    const pet = (ref: TypeRef): Model => ({ name: 'Pet', fields: [{ name: 'ref', type: ref, required: false }] });

    it('compares the kept variants of an inner union that also gained a variant, beside the additive widening', () => {
      // The review's document: `anyOf: [boolean, anyOf: [string(maxLength: 100), integer]]`
      // → `anyOf: [boolean, anyOf: [string(maxLength: 10), integer, array<string>]]`.
      const before = pet(anyOf([boolean, anyOf([string({ maxLength: 100 }), integer])]));
      const after = pet(
        anyOf([boolean, anyOf([string({ maxLength: 10 }), integer, { kind: 'array', items: string() }])]),
      );
      expect(diffModels([before], [after], new Map([['Pet', 'request' as const]]))).toEqual([
        {
          kind: 'model-modified',
          name: 'Pet',
          fieldChanges: [
            {
              kind: 'field-type-changed',
              fieldName: 'ref',
              classification: 'additive',
              details: 'variant array<string> added',
            },
            {
              kind: 'field-constraints-changed',
              fieldName: 'ref',
              classification: 'breaking',
              details: 'variants[1].variants[0].maxLength 100 → 10',
            },
          ],
          deprecatedChanged: false,
          classification: 'breaking',
        },
      ]);
      // The widening alone is still additive, and the inner union's variants pair with their own.
      const widened = pet(
        anyOf([boolean, anyOf([string({ maxLength: 100 }), integer, { kind: 'array', items: string() }])]),
      );
      expect(diffModels([before], [widened])).toMatchObject([
        { fieldChanges: [{ kind: 'field-type-changed', classification: 'additive' }], classification: 'additive' },
      ]);
      expect(
        pairVariants(
          before.fields[0].type.kind === 'union' ? before.fields[0].type.variants : [],
          after.fields[0].type.kind === 'union' ? after.fields[0].type.variants : [],
        ),
      ).toEqual(
        new Map([
          [0, boolean],
          [1, anyOf([string({ maxLength: 100 }), integer])],
        ]),
      );
    });

    for (const openapi of ONE_OPENAPI_VERSION) {
      it(`reports a kept variant of a widened inner union from a parsed document (OpenAPI ${openapi})`, async () => {
        const doc = (maxLength: number, extra: unknown[]) =>
          petsDoc(openapi, {
            Pet: petWith({
              ref: {
                anyOf: [{ type: 'boolean' }, { anyOf: [{ type: 'string', maxLength }, { type: 'integer' }, ...extra] }],
              },
            }),
          });
        const report = diffSpecs(
          await parse('old', doc(100, [])),
          await parse('new', doc(10, [{ type: 'array', items: { type: 'string' } }])),
        );
        expect(fieldChangesOf(report.changes, 'Pet')).toEqual([
          {
            kind: 'field-type-changed',
            fieldName: 'ref',
            classification: 'additive',
            details: 'variant array<string> added',
          },
          {
            kind: 'field-constraints-changed',
            fieldName: 'ref',
            classification: 'breaking',
            details: 'variants[1].variants[0].maxLength 100 → 10',
          },
        ]);
      });
    }

    it('judges minimum and exclusiveMinimum (maximum and exclusiveMaximum) as the one bound they make', () => {
      // `exclusiveMinimum: 0` → `minimum: 0` admits the 0 it rejected: loosened.
      expect(constraintsTightened({ exclusiveMinimum: 0 }, { minimum: 0 })).toBe(false);
      expect(constraintsTightened({ minimum: 0 }, { exclusiveMinimum: 0 })).toBe(true);
      expect(constraintsTightened({ exclusiveMaximum: 10 }, { maximum: 10 })).toBe(false);
      expect(constraintsTightened({ maximum: 10 }, { exclusiveMaximum: 10 })).toBe(true);
      // Moved inward or outward, whichever keyword spells it.
      expect(constraintsTightened({ exclusiveMinimum: 0 }, { minimum: 1 })).toBe(true);
      expect(constraintsTightened({ minimum: 1 }, { exclusiveMinimum: 0 })).toBe(false);
      expect(constraintsTightened({ exclusiveMaximum: 10 }, { maximum: 9 })).toBe(true);
      expect(constraintsTightened({ maximum: 9 }, { exclusiveMaximum: 10 })).toBe(false);
      // Both declared: the stricter one is the bound, so losing the looser one changes nothing.
      expect(constraintsTightened({ minimum: 5, exclusiveMinimum: 0 }, { minimum: 5 })).toBe(false);
      expect(constraintsTightened({ minimum: 5 }, { minimum: 5, exclusiveMinimum: 0 })).toBe(false);
      expect(constraintsTightened({ minimum: 0, exclusiveMinimum: 0 }, { minimum: 0 })).toBe(false);
      expect(constraintsTightened({ minimum: 0 }, { minimum: 0, exclusiveMinimum: 0 })).toBe(true);
      expect(constraintsTightened({ maximum: 5, exclusiveMaximum: 10 }, { maximum: 5 })).toBe(false);
      // Added, removed, and every other keyword on its own.
      expect(constraintsTightened(undefined, { minimum: 0 })).toBe(true);
      expect(constraintsTightened({ minimum: 0 }, undefined)).toBe(false);
      expect(constraintsTightened({ minimum: 0, maxLength: 10 }, { minimum: 0, maxLength: 5 })).toBe(true);
      expect(constraintsTightened({ exclusiveMinimum: 0, pattern: '^a' }, { minimum: 0, pattern: '^a' })).toBe(false);
      // A numeric keyword judged on its own reads as if its twin were absent.
      expect(keywordTightened('minimum', undefined, 0)).toBe(true);
      expect(keywordTightened('exclusiveMinimum', 0, undefined)).toBe(false);
      expect(keywordTightened('maximum', 10, 5)).toBe(true);
    });

    it('reports exclusiveMinimum → minimum as loosened, with both keywords in details', () => {
      expect(constraintsShift({ constraints: { exclusiveMinimum: 0 } }, { constraints: { minimum: 0 } })).toEqual({
        oldConstraints: { exclusiveMinimum: 0 },
        newConstraints: { minimum: 0 },
        details: 'minimum <unset> → 0; exclusiveMinimum 0 → <unset>',
        tightened: false,
      });
      expect(
        constraintsShift({ constraints: { minimum: 5, exclusiveMinimum: 0 } }, { constraints: { minimum: 5 } }),
      ).toEqual({
        oldConstraints: { minimum: 5, exclusiveMinimum: 0 },
        newConstraints: { minimum: 5 },
        details: 'exclusiveMinimum 0 → <unset>',
        tightened: false,
      });
    });

    it('exits 1 for the OpenAPI 3.0 boolean exclusiveMinimum flipped off, and for exclusiveMinimum → minimum in 3.1', async () => {
      const limitDoc = (openapi: string, limit: Record<string, unknown>) =>
        petsDoc(
          openapi,
          { Pet: petWith({}) },
          { getPet: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', ...limit } }] } },
        );
      const exclusive30 = limitDoc('3.0.3', { minimum: 0, exclusiveMinimum: true });
      const inclusive30 = limitDoc('3.0.3', { minimum: 0, exclusiveMinimum: false });
      const expected = [
        {
          kind: 'param-constraints-changed',
          paramName: 'limit',
          classification: 'additive',
          paramLocation: 'query',
          oldConstraints: { exclusiveMinimum: 0 },
          newConstraints: { minimum: 0 },
          details: 'minimum <unset> → 0; exclusiveMinimum 0 → <unset>',
        },
      ];
      expect(
        paramChangesOf(diffSpecs(await parse('old', exclusive30), await parse('new', inclusive30)).changes, 'getPet'),
      ).toEqual(expected);
      expect(await exitCodeOf(exclusive30, inclusive30)).toBe(1);
      expect(await exitCodeOf(inclusive30, exclusive30)).toBe(2);
      const exclusive31 = limitDoc('3.1.0', { exclusiveMinimum: 0 });
      const inclusive31 = limitDoc('3.1.0', { minimum: 0 });
      expect(
        paramChangesOf(diffSpecs(await parse('old', exclusive31), await parse('new', inclusive31)).changes, 'getPet'),
      ).toEqual(expected);
      expect(await exitCodeOf(exclusive31, inclusive31)).toBe(1);
      expect(await exitCodeOf(inclusive31, exclusive31)).toBe(2);
    });

    for (const openapi of ONE_OPENAPI_VERSION) {
      it(`reports a default-valued lower bound added as additive, exit 1, on a field, a parameter and a model (OpenAPI ${openapi}; round 2)`, async () => {
        const doc = (declared: boolean) =>
          petsDoc(
            openapi,
            {
              Pet: petWith(
                {
                  name: { type: 'string', ...(declared ? { minLength: 0 } : {}) },
                  tags: { type: 'array', items: { type: 'string' }, ...(declared ? { minItems: 0 } : {}) },
                },
                declared ? { minProperties: 0, dependentRequired: { name: [] } } : {},
              ),
            },
            {
              getPet: {
                parameters: [
                  { name: 'petId', in: 'path', required: true, schema: { type: 'string' } },
                  { name: 'limit', in: 'query', schema: { type: 'integer', ...(declared ? { minimum: 0 } : {}) } },
                ],
              },
            },
          );
        const report = diffSpecs(await parse('old', doc(false)), await parse('new', doc(true)));
        expect(report.changes).toMatchObject([
          {
            kind: 'model-modified',
            name: 'Pet',
            fieldChanges: [
              {
                kind: 'field-constraints-changed',
                fieldName: 'name',
                classification: 'additive',
                details: 'minLength <unset> → 0',
              },
              {
                kind: 'field-constraints-changed',
                fieldName: 'tags',
                classification: 'additive',
                details: 'minItems <unset> → 0',
              },
            ],
            constraintsChanged: true,
            newConstraints: { minProperties: 0, dependentRequired: { name: [] } },
            details: 'minProperties <unset> → 0; dependentRequired <unset> → {"name":[]}',
            classification: 'additive',
          },
          {
            kind: 'operation-modified',
            operationName: 'getPet',
            // A numeric bound has no default: `minimum: 0` added rejects every negative value.
            paramChanges: [
              {
                kind: 'param-constraints-changed',
                paramName: 'limit',
                classification: 'breaking',
                details: 'minimum <unset> → 0',
              },
            ],
            classification: 'breaking',
          },
        ]);
        const withoutLimit = (declared: boolean) =>
          petsDoc(openapi, {
            Pet: petWith(
              { name: { type: 'string', ...(declared ? { minLength: 0 } : {}) } },
              declared ? { minProperties: 0 } : {},
            ),
          });
        expect(await exitCodeOf(withoutLimit(false), withoutLimit(true))).toBe(1);
        expect(await exitCodeOf(withoutLimit(true), withoutLimit(false))).toBe(1);
      });
    }

    for (const openapi of ONE_OPENAPI_VERSION) {
      it(`judges minContains added, removed or changed only with contains (OpenAPI ${openapi}; rounds 3 and 4)`, async () => {
        // Pet is both sent and received. With contains, removing zero restores the default of one.
        const doc = (minContains: number | undefined, withContains: boolean) =>
          petsDoc(openapi, {
            Pet: petWith({
              tags: {
                type: 'array',
                items: { type: 'string' },
                ...(withContains ? { contains: { type: 'string', pattern: '^featured_' } } : {}),
                ...(minContains === undefined ? {} : { minContains }),
              },
            }),
          });
        for (const withContains of [false, true]) {
          const matching = withContains ? { contains: { type: 'string', pattern: '^featured_' } } : undefined;
          const classification = withContains ? 'breaking' : 'additive';
          const code = withContains ? 2 : 1;
          const oldSpec = await parse('old', doc(0, withContains));
          const newSpec = await parse('new', doc(undefined, withContains));
          expect(fieldChangesOf(diffSpecs(oldSpec, newSpec).changes, 'Pet'), `contains: ${withContains}`).toEqual([
            {
              kind: 'field-constraints-changed',
              fieldName: 'tags',
              classification,
              oldConstraints: { ...matching, minContains: 0 },
              ...(matching && { newConstraints: matching }),
              details: 'minContains 0 → <unset>',
            },
          ]);
          expect(fieldChangesOf(diffSpecs(newSpec, oldSpec).changes, 'Pet')).toMatchObject([
            { classification, details: 'minContains <unset> → 0' },
          ]);
          expect(await exitCodeOf(doc(0, withContains), doc(undefined, withContains))).toBe(code);
          expect(await exitCodeOf(doc(undefined, withContains), doc(0, withContains))).toBe(code);
          expect(await exitCodeOf(doc(2, withContains), doc(0, withContains))).toBe(code);
          expect(await exitCodeOf(doc(0, withContains), doc(2, withContains))).toBe(code);
        }
        // A real lower bound removed from below its default is still tightened (round 3): `minItems`
        // has no such default above 0, so the rule only ever loosens — `minItems: 3` removed exits 1.
        const items = (minItems: number | undefined) =>
          petsDoc(openapi, {
            Pet: petWith({
              tags: { type: 'array', items: { type: 'string' }, ...(minItems === undefined ? {} : { minItems }) },
            }),
          });
        expect(await exitCodeOf(items(3), items(undefined))).toBe(1);
        expect(await exitCodeOf(items(undefined), items(3))).toBe(2);
      });
    }

    it('compares a chain of nested unions once per pair of types, however deep', () => {
      // Each level: a union of the next level and an integer; the leaf a string with `maxLength`.
      const chain = (depth: number, maxLength: number): TypeRef =>
        depth === 0 ? string({ maxLength }) : anyOf([chain(depth - 1, maxLength), integer]);
      const depth = 40;
      expect(constraintsShift({ type: chain(depth, 100) }, { type: chain(depth, 100) })).toBeUndefined();
      expect(constraintsShift({ type: chain(depth, 100) }, { type: chain(depth, 10) })).toEqual({
        details: `${'variants[0].'.repeat(depth)}maxLength 100 → 10`,
        tightened: true,
      });
      expect(pairVariants([chain(depth, 100), integer], [integer, chain(depth, 100)])).toEqual(
        new Map([
          [0, integer],
          [1, chain(depth, 100)],
        ]),
      );
    });
  });
});
