import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec, type ParseOptions } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import type { ApiSpec, Model, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #792: the error-body fold keys a body on the bases it names (#755),
 * and its names spell fields only. So two groups of inline `allOf` bodies
 * that extend different components ask for one name. The group ordered
 * second was left as the parser built it: one model per operation for
 * bodies of one shape on one component, and since #778 without a warning.
 *
 * Such a group now folds. It takes the shared name with the components
 * its bodies extend after the stem: `ErrorBodyOnValidationError`. The
 * group that holds the plain name keeps it. A spelled name that anything
 * holds leaves the group as it was, in silence.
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-792-'));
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
const pathParameter = [{ name: 'petId', in: 'path', required: true, schema: string }];
type Errors = Record<string, unknown>;
const errorsOf = (errors: Errors): Doc =>
  Object.fromEntries(Object.entries(errors).map(([status, schema]) => [status, error(schema)]));
/** The issue's paths: `POST /pets` (`createPet`), `DELETE /pets/{petId}` (`deletePet`), and more operations by id. */
const pets = (createPet: Errors, deletePet: Errors, more: Record<string, Errors> = {}): Doc => ({
  '/pets': { post: { operationId: 'createPet', responses: { ...created, ...errorsOf(createPet) } } },
  '/pets/{petId}': {
    delete: {
      operationId: 'deletePet',
      parameters: pathParameter,
      responses: { ...noContent, ...errorsOf(deletePet) },
    },
  },
  ...Object.fromEntries(
    Object.entries(more).map(([operationId, errors]) => [
      `/pets/{petId}/${operationId}`,
      { post: { operationId, parameters: pathParameter, responses: { ...noContent, ...errorsOf(errors) } } },
    ]),
  ),
});
const OPERATIONS = ['createPet', 'deletePet', 'archivePet', 'renamePet', 'feedPet', 'washPet'];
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
  /** Every model that is no component of `schemas`, as the issue's script prints one, sorted. */
  models: string[];
  spec: ApiSpec;
}

/** A model as the issue's script prints it: `ErrorBody bases [PetError] { message, code? }`. */
const describeModel = (model: Model): string =>
  `${model.name} bases [${(model.bases ?? []).map((base) => (base.kind === 'model' ? base.name : base.kind)).join(', ')}] { ${model.fields
    .map(({ name, required }) => `${name}${required ? '' : '?'}`)
    .join(', ')} }`;

/** The names of the models `type` references, in the order it lists them. */
const modelsIn = (type: TypeRef): string[] => {
  switch (type.kind) {
    case 'model':
      return [type.name];
    case 'array':
      return modelsIn(type.items);
    case 'nullable':
      return modelsIn(type.inner);
    case 'map':
      return modelsIn(type.valueType);
    case 'union':
      return type.variants.flatMap(modelsIn);
    default:
      return [];
  }
};

/** Parses `doc` and reads what the issue's script reads: the warnings, and each error body's model with its bases. */
async function read(doc: unknown, options?: ParseOptions, components: Doc = schemas): Promise<Read> {
  warn.mockClear();
  const spec = await parseSpec(await writeDoc(doc), options);
  const warnings = warn.mock.calls.map(([message]) => String(message));
  const byName = new Map(spec.models.map((model) => [model.name, model]));
  const errors: string[] = [];
  const nestedUnder = (model: Model, indent: string, seen: Set<string>): void => {
    for (const field of model.fields) {
      for (const name of modelsIn(field.type)) {
        const nested = byName.get(name);
        if (!nested || name in components || seen.has(name)) continue;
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
  const models = spec.models
    .filter((model) => !(model.name in components))
    .map(describeModel)
    .sort();
  return { warnings, errors, models, spec };
}

/** The fold's warning for a name another shape holds. */
const told = (left: string, name: string, holder: string, kept: string) =>
  `[oagen] Warning: The shared error body ${left} would be named "${name}", which ${holder} already holds — keeping ${kept}; give the two the same shape, or rename one`;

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

/**
 * How the error bodies of a document hang together, apart from every name
 * and from the fields that reference no model: each error site's model by
 * the order it first appears in, and under each model the fields that
 * reference models. Two documents whose nested bodies differ in a field
 * in one and in a component in the other fold alike when this is equal.
 */
function structure({ spec }: Read, components: Doc = schemas): string[] {
  const byName = new Map(spec.models.map((model) => [model.name, model]));
  const ids = new Map<string, string>();
  const idOf = (name: string): string => {
    if (name in components) return name;
    if (!ids.has(name)) ids.set(name, `M${ids.size + 1}`);
    return ids.get(name)!;
  };
  const show = (type: TypeRef): string => {
    switch (type.kind) {
      case 'model':
        return idOf(type.name);
      case 'array':
        return `${show(type.items)}[]`;
      case 'nullable':
        return `${show(type.inner)} | null`;
      case 'map':
        return `map<${show(type.valueType)}>`;
      case 'union':
        return `${type.compositionKind ?? 'union'}<${type.variants.map(show).sort().join(' | ')}>`;
      default:
        return type.kind;
    }
  };
  const lines: string[] = [];
  const described = new Set<string>();
  const describe = (name: string): void => {
    const model = byName.get(name);
    if (!model || name in components || described.has(name)) return;
    described.add(name);
    const fields = model.fields.filter((field) => modelsIn(field.type).some((nested) => !(nested in components)));
    lines.push(
      `${idOf(name)} { ${fields.map((field) => `${field.name}${field.required ? '' : '?'}: ${show(field.type)}`).join(', ')} }`,
    );
    for (const field of fields) for (const nested of modelsIn(field.type)) describe(nested);
  };
  for (const op of spec.services.flatMap((service) => service.operations)) {
    for (const entry of op.errors) {
      if (entry.type?.kind !== 'model') continue;
      lines.push(`${op.name} ${entry.statusCode}: ${idOf(entry.type.name)}`);
      describe(entry.type.name);
    }
  }
  return lines;
}

describe('#792 error bodies of one shape whose name bodies on another component hold', () => {
  describe.each(VERSIONS)('OpenAPI %s', (openapi) => {
    const onValidation = based(['ValidationError']);
    const onPet = based(['PetError']);
    const onAuth = based(['AuthError']);
    /** One operation per body, each under `400`. */
    const each = (bodies: unknown[], more: Doc = {}, options?: ParseOptions) =>
      read(document(openapi, operations(bodies), more), options, { ...schemas, ...more });

    describe('the issue’s documents', () => {
      const repro = document(openapi, pets({ '400': onValidation, '422': onPet }, { '400': onValidation }));
      const without422 = document(openapi, pets({ '400': onValidation }, { '400': onValidation }));

      it('gives the two `400` bodies of `repro.json` one model with `bases: [ValidationError]`, and prints nothing', async () => {
        const { warnings, errors, models } = await read(repro);
        expect(warnings).toEqual([]);
        // The lines of the issue's script.
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          'createPet 422: ErrorBody bases [PetError] { message, code? }',
          'deletePet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
        ]);
        expect(models).toEqual([
          'ErrorBody bases [PetError] { message, code? }',
          'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
        ]);
      });

      it('gives the shared model what the two bodies share without the `422`, apart from its name', async () => {
        const alone = await read(without422);
        expect(alone.warnings).toEqual([]);
        expect(alone.errors).toEqual([
          'createPet 400: ErrorBody bases [ValidationError] { message, fields?, code? }',
          'deletePet 400: ErrorBody bases [ValidationError] { message, fields?, code? }',
        ]);
        const beside = await read(repro);
        const shared = (spec: ApiSpec, name: string) => {
          const { name: _name, ...rest } = spec.models.find((model) => model.name === name)!;
          return rest;
        };
        expect(shared(beside.spec, 'ErrorBodyOnValidationError')).toEqual(shared(alone.spec, 'ErrorBody'));
        // Each field still names the base it comes from.
        expect(
          beside.spec.models
            .find((model) => model.name === 'ErrorBodyOnValidationError')!
            .fields.map(
              (field) =>
                `${field.name} ← ${field.inheritedFrom?.kind === 'model' ? field.inheritedFrom.name : 'its own'}`,
            ),
        ).toEqual(['message ← ValidationError', 'fields ← ValidationError', 'code ← its own']);
      });

      it('leaves both as the parser built them with the fold off', async () => {
        const { warnings, errors } = await read(repro, { collapseErrorBodies: false });
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: CreatePetError400 bases [ValidationError] { message, fields?, code? }',
          'createPet 422: CreatePetError422 bases [PetError] { message, code? }',
          'deletePet 400: DeletePetError400 bases [ValidationError] { message, fields?, code? }',
        ]);
      });

      it('still moves the `400` bodies off `ErrorBody` when the `422` is added, which `oagen diff` reports', async () => {
        // Left as it is: the group whose key sorts first holds the plain name.
        expect(await diffLines(without422, repro)).toEqual([
          'additive model-added ErrorBodyOnValidationError',
          'breaking model-modified ErrorBody [breaking field-removed fields]',
          'additive operation-modified createPet',
          'additive operation-modified deletePet',
        ]);
        expect(await diffExit(without422, repro)).toBe(2);
        expect(await diffLines(repro, without422)).toEqual([
          'breaking model-removed ErrorBodyOnValidationError',
          'additive model-modified ErrorBody [additive field-added fields]',
          'breaking operation-modified createPet',
          'additive operation-modified deletePet',
        ]);
        expect(await diffExit(repro, without422)).toBe(2);
      });

      it('leaves the folds that have no such group as they are', async () => {
        // Every body on one component.
        expect(await read(document(openapi, pets({ '400': onPet, '422': onPet }, { '400': onPet })))).toMatchObject({
          warnings: [],
          models: ['ErrorBody bases [PetError] { message, code? }'],
        });
        // Plain bodies.
        expect(await read(document(openapi, pets({ '400': plain }, { '400': plain })))).toMatchObject({
          warnings: [],
          models: ['ErrorBody bases [] { message, code? }'],
        });
      });
    });

    describe('which group spells its components, and how many bodies it has', () => {
      it('gives a losing group of one body the spelled name too, so a second body on the component renames no model', async () => {
        const one = document(openapi, pets({ '400': onValidation }, { '400': onPet }));
        expect(await read(one)).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
            'deletePet 400: ErrorBody bases [PetError] { message, code? }',
          ],
        });
        // A second body on `ValidationError`, under another operation: the models are the same two.
        const two = document(
          openapi,
          pets({ '400': onValidation }, { '400': onPet }, { archivePet: { '400': onValidation } }),
        );
        expect(await read(two)).toMatchObject({
          warnings: [],
          models: [
            'ErrorBody bases [PetError] { message, code? }',
            'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          ],
        });
        expect(await diffLines(one, two)).toMatchInlineSnapshot(`
          [
            "additive operation-added archivePet",
          ]
        `);
        expect(await diffExit(one, two)).toBe(1);
        // And a second body under another status code of the same operation.
        const status = document(openapi, pets({ '400': onValidation, '409': onValidation }, { '400': onPet }));
        expect(await diffLines(one, status)).toMatchInlineSnapshot(`
          [
            "additive operation-modified createPet",
          ]
        `);
        expect(await diffExit(one, status)).toBe(1);
      });

      it('names the groups by their components, whichever has more bodies and wherever they stand', async () => {
        // The issue's document mirrored: two bodies on `PetError`, one on `ValidationError`.
        expect(
          await read(document(openapi, pets({ '400': onPet, '422': onValidation }, { '400': onPet }))),
        ).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBody bases [PetError] { message, code? }',
            'createPet 422: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
            'deletePet 400: ErrorBody bases [PetError] { message, code? }',
          ],
        });
        // The `422` on `PetError` under `deletePet` instead.
        expect(
          await read(document(openapi, pets({ '400': onValidation }, { '400': onValidation, '422': onPet }))),
        ).toMatchObject({
          warnings: [],
          errors: [
            'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
            'deletePet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
            'deletePet 422: ErrorBody bases [PetError] { message, code? }',
          ],
        });
        // Two bodies on each component.
        expect(
          await read(
            document(openapi, pets({ '400': onValidation, '422': onPet }, { '400': onValidation, '422': onPet })),
          ),
        ).toMatchObject({
          warnings: [],
          models: [
            'ErrorBody bases [PetError] { message, code? }',
            'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          ],
        });
        // Three bodies in the group that loses the name.
        const three = await read(
          document(
            openapi,
            pets(
              { '400': onValidation, '422': onPet },
              { '400': onValidation },
              { archivePet: { '400': onValidation } },
            ),
          ),
        );
        expect(three.warnings).toEqual([]);
        expect(three.errors.filter((line) => line.includes('ErrorBodyOnValidationError'))).toHaveLength(3);
        expect(three.models).toHaveLength(2);
      });

      it('gives the first of three groups the plain name, and each other one its own components', async () => {
        const { warnings, errors, models } = await read(
          document(
            openapi,
            pets({ '400': onValidation, '401': onAuth, '422': onPet }, { '400': onValidation, '401': onAuth }),
          ),
        );
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          'createPet 401: ErrorBody bases [AuthError] { message, realm?, code? }',
          'createPet 422: ErrorBodyOnPetError bases [PetError] { message, code? }',
          'deletePet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          'deletePet 401: ErrorBody bases [AuthError] { message, realm?, code? }',
        ]);
        expect(models).toHaveLength(3);
      });

      it('gives the same names whatever the order of the bodies and of the operations', async () => {
        const bodies = [onValidation, onPet, onValidation, onAuth, onValidation, onPet];
        const written = await each(bodies);
        const turned = await each([...bodies].reverse());
        expect(written.warnings).toEqual([]);
        expect(turned.warnings).toEqual([]);
        expect(written.models).toEqual([
          'ErrorBody bases [AuthError] { message, realm?, code? }',
          'ErrorBodyOnPetError bases [PetError] { message, code? }',
          'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
        ]);
        expect(turned.models).toEqual(written.models);
        // Each operation keeps its body's model: the operations are turned with the bodies.
        const byOperation = (lines: string[]) => lines.map((line) => line.replace(/^\S+ /, '')).sort();
        expect(byOperation(turned.errors)).toEqual(byOperation(written.errors));
      });
    });

    describe('the name', () => {
      // Each row: the body that keeps the name its fields give, the body on other components, and the two names.
      const pinned = (value: string, field = 'code') => obj({ [field]: { type: 'string', const: value } }, [field]);
      const rows: Array<[string, Doc, Doc, string, string]> = [
        ['one component', onPet, onValidation, 'ErrorBody', 'ErrorBodyOnValidationError'],
        [
          'two components, in the order the body names them',
          based(['PetError', 'Limited']),
          based(['ValidationError', 'Retryable']),
          'ErrorBody',
          'ErrorBodyOnValidationErrorAndRetryable',
        ],
        [
          'before `With` and a required field',
          based(['PetError'], obj({ code: string }, ['code'])),
          based(['ValidationError'], obj({ code: string }, ['code'])),
          'ErrorBodyWithCode',
          'ErrorBodyOnValidationErrorWithCode',
        ],
        [
          'after a value name',
          based(['PetError'], pinned('pet_error')),
          based(['ValidationError'], pinned('pet_error')),
          'PetErrorErrorBody',
          'PetErrorErrorBodyOnValidationError',
        ],
        [
          'after a value name with its field',
          based(['PetError'], pinned('gone', 'reason')),
          based(['ValidationError'], pinned('gone', 'reason')),
          'GoneReasonErrorBody',
          'GoneReasonErrorBodyOnValidationError',
        ],
        [
          'before `WithoutMessage`',
          based(['Limited'], obj({ code: string }, ['code'])),
          based(['Retryable'], obj({ code: string }, ['code'])),
          'ErrorBodyWithCodeWithoutMessage',
          'ErrorBodyOnRetryableWithCodeWithoutMessage',
        ],
        [
          'in the `Optional` family',
          based(['Limited']),
          based(['Retryable']),
          'OptionalErrorBodyWithCodeRetryAfterIntegerWithoutMessage',
          'OptionalErrorBodyOnRetryableWithCodeRetryAfterIntegerWithoutMessage',
        ],
        [
          'in the OAuth family',
          based(['Limited'], obj({ error: string, error_description: string }, ['error', 'error_description'])),
          based(['Retryable'], obj({ error: string, error_description: string }, ['error', 'error_description'])),
          'OAuthErrorBody',
          'OAuthErrorBodyOnRetryable',
        ],
      ];
      it.each(rows)('follows the stem: %s', async (_label, holder, loser, plainName, spelled) => {
        const { warnings, errors } = await each([loser, holder, loser]);
        expect(warnings).toEqual([]);
        expect(errors.map((line) => line.replace(/ bases .*$/, ''))).toEqual([
          `createPet 400: ${spelled}`,
          `deletePet 400: ${plainName}`,
          `archivePet 400: ${spelled}`,
        ]);
      });

      it('lists the components of the error bodies nested under the body after its own', async () => {
        // The parents extend nothing themselves: their `detail` does.
        const parent = (detail: unknown): Doc => obj({ message: string, detail }, ['message', 'detail']);
        expect(
          (await each([parent(based(['Retryable'])), parent(based(['Limited'])), parent(based(['Retryable']))])).models,
        ).toEqual([
          'ErrorBodyOnRetryableWithCodeRetryAfterIntegerDetail bases [] { message, detail }',
          'ErrorBodyOnRetryableWithCodeRetryAfterIntegerDetailDetail bases [Retryable] { retryAfter?, code? }',
          'ErrorBodyWithCodeRetryAfterIntegerDetail bases [] { message, detail }',
          'ErrorBodyWithCodeRetryAfterIntegerDetailDetail bases [Limited] { retryAfter?, code? }',
        ]);
        // Both levels: the body's own component, then its `detail`'s.
        const both = (own: string, nested: string): Doc => based([own], obj({ detail: based([nested]) }, ['detail']));
        expect(
          (
            await each([
              both('ValidationError', 'Retryable'),
              both('PetError', 'Limited'),
              both('ValidationError', 'Retryable'),
            ])
          ).models,
        ).toEqual([
          'ErrorBodyOnValidationErrorAndRetryableWithCodeRetryAfterIntegerDetail bases [ValidationError] { message, fields?, detail }',
          'ErrorBodyOnValidationErrorAndRetryableWithCodeRetryAfterIntegerDetailDetail bases [Retryable] { retryAfter?, code? }',
          'ErrorBodyWithCodeRetryAfterIntegerDetail bases [PetError] { message, detail }',
          'ErrorBodyWithCodeRetryAfterIntegerDetailDetail bases [Limited] { retryAfter?, code? }',
        ]);
      });

      it('names the error bodies under such a group from it, and the singular of an array still replaces the plural', async () => {
        // Items on other components under plain parents: the parents ask for one name, and so do the items.
        const listing = (base: string): Doc =>
          obj({ message: string, errors: { type: 'array', items: based([base], obj({ field: string }, ['field'])) } }, [
            'message',
            'errors',
          ]);
        const required = await each([listing('Retryable'), listing('Limited'), listing('Retryable')]);
        expect(required.warnings).toEqual([]);
        expect(required.errors).toMatchInlineSnapshot(`
          [
            "createPet 400: ErrorBodyOnRetryableWithFieldErrors bases [] { message, errors }",
            "    errors: ErrorBodyOnRetryableWithFieldError bases [Retryable] { retryAfter?, field }",
            "deletePet 400: ErrorBodyWithFieldErrors bases [] { message, errors }",
            "    errors: ErrorBodyWithFieldError bases [Limited] { retryAfter?, field }",
            "archivePet 400: ErrorBodyOnRetryableWithFieldErrors bases [] { message, errors }",
            "    errors: ErrorBodyOnRetryableWithFieldError bases [Retryable] { retryAfter?, field }",
          ]
        `);
        // An optional `errors` under bodies on other components: each parent's items are named from the parent.
        const optional = (base: string, field: string): Doc =>
          based([base], obj({ errors: { type: 'array', items: obj({ [field]: string }, [field]) } }));
        const under = await each([
          optional('ValidationError', 'field'),
          optional('PetError', 'code'),
          optional('ValidationError', 'field'),
        ]);
        expect(under.warnings).toEqual([]);
        expect(under.errors).toMatchInlineSnapshot(`
          [
            "createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, errors? }",
            "    errors: ErrorBodyOnValidationErrorErrorWithField bases [] { field }",
            "deletePet 400: ErrorBody bases [PetError] { message, errors? }",
            "    errors: ErrorBodyErrorWithCode bases [] { code }",
            "archivePet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, errors? }",
            "    errors: ErrorBodyOnValidationErrorErrorWithField bases [] { field }",
          ]
        `);
      });

      it('lists a nested body’s components in the clause where the group that holds the name extends them too', async () => {
        // The items extend `Retryable` under both parents, so they are one model, named from the parent that holds the plain name.
        const listing = (base: string): Doc =>
          based(
            [base],
            obj({ errors: { type: 'array', items: based(['Retryable'], obj({ field: string }, ['field'])) } }, [
              'errors',
            ]),
          );
        const { warnings, errors } = await each([
          listing('ValidationError'),
          listing('PetError'),
          listing('ValidationError'),
        ]);
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationErrorAndRetryableWithFieldErrors bases [ValidationError] { message, fields?, errors }',
          '    errors: ErrorBodyWithFieldError bases [Retryable] { retryAfter?, field }',
          'deletePet 400: ErrorBodyWithFieldErrors bases [PetError] { message, errors }',
          '    errors: ErrorBodyWithFieldError bases [Retryable] { retryAfter?, field }',
          'archivePet 400: ErrorBodyOnValidationErrorAndRetryableWithFieldErrors bases [ValidationError] { message, fields?, errors }',
          '    errors: ErrorBodyWithFieldError bases [Retryable] { retryAfter?, field }',
        ]);
      });

      it('gives no name read from fields or values the clause after its stem', async () => {
        // A field's token follows `With`; a value's stands before the stem.
        const names = async (body: Doc): Promise<string[]> =>
          (await each([body])).models.map((line) => line.split(' ')[0]);
        const required = (field: string): Doc => obj({ message: string, [field]: string }, ['message', field]);
        const all = [
          ...(await names(required('on'))),
          ...(await names(required('on_validation_error'))),
          ...(await names(required('OnValidationError'))),
          ...(await names(obj({ on_validation_error: string }, ['on_validation_error']))),
          ...(await names(obj({ on_validation_error: string }))),
          ...(await names(
            obj({ message: string, code: { type: 'string', const: 'on_validation_error' } }, ['message', 'code']),
          )),
          ...(await names(
            obj({ message: string, on: { type: 'string', const: 'validation_error' } }, ['message', 'on']),
          )),
          ...(await names(obj({}))),
        ];
        expect(all).toEqual([
          'ErrorBodyWithOn',
          'ErrorBodyWithOnValidationError',
          'ErrorBodyWithOnValidationError',
          'ErrorBodyWithOnValidationErrorWithoutMessage',
          'OptionalErrorBodyWithOnValidationErrorWithoutMessage',
          'OnValidationErrorErrorBody',
          'ValidationErrorOnErrorBody',
          'ErrorBodyEmpty',
        ]);
        expect(all.filter((name) => /ErrorBodyOn/.test(name))).toEqual([]);
      });
    });

    describe('a spelled name that something holds: the group stays as the parser built it, in silence', () => {
      const asParsed = [
        'CreatePetError400 bases [ValidationError] { message, fields?, code? }',
        'DeletePetError400 bases [ValidationError] { message, fields?, code? }',
      ];

      it('leaves the group beside a component schema of the spelled name, whatever its shape', async () => {
        const other = await each([onValidation, onValidation, onPet], {
          ErrorBodyOnValidationError: obj({ id: string }),
        });
        expect(other.warnings).toEqual([]);
        expect(other.models).toEqual([...asParsed, 'ErrorBody bases [PetError] { message, code? }']);
        // A component of the bodies' own shape and base takes none of them either: the fold measures no body against it.
        const same = await each([onValidation, onValidation, onPet], {
          ErrorBodyOnValidationError: { allOf: [R('ValidationError')], properties: { code: string } },
        });
        expect(same.warnings).toEqual([]);
        expect(same.models).toEqual([...asParsed, 'ErrorBody bases [PetError] { message, code? }']);
        // Under another name the component leaves the spelled name to the bodies.
        const renamed = await each([onValidation, onValidation, onPet], { Problem: obj({ id: string }) });
        expect(renamed.models).toEqual([
          'ErrorBody bases [PetError] { message, code? }',
          'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
        ]);
      });

      it('leaves an enum its name: the values bodies pin `on_validation_error` to', async () => {
        const pinning = (value: string): Doc =>
          obj({ message: string, on_validation_error: { type: 'string', const: value } }, [
            'message',
            'on_validation_error',
          ]);
        const { warnings, models, spec } = await each([onValidation, onValidation, onPet, pinning('a'), pinning('b')]);
        expect(warnings).toEqual([]);
        expect(spec.enums.map((e) => e.name)).toEqual(['ErrorBodyOnValidationError']);
        expect(models).toEqual([
          ...asParsed,
          'ErrorBody bases [PetError] { message, code? }',
          'ErrorBodyWithOnValidationError bases [] { message, on_validation_error }',
        ]);
      });

      it('leaves a nested error body its name: `ErrorBody` and an optional `on_validation_error`', async () => {
        const reason = obj({ reason: string }, ['reason']);
        const { warnings, models } = await each([
          based(['ValidationError'], reason),
          based(['ValidationError'], reason),
          based(['PetError'], reason),
          obj({ message: string, on_validation_error: reason }, ['message']),
        ]);
        expect(warnings).toEqual([]);
        expect(models).toEqual([
          'CreatePetError400 bases [ValidationError] { message, fields?, reason }',
          'DeletePetError400 bases [ValidationError] { message, fields?, reason }',
          'ErrorBody bases [] { message, on_validation_error? }',
          'ErrorBodyOnValidationErrorWithReason bases [] { reason }',
          'ErrorBodyWithReason bases [PetError] { message, reason }',
        ]);
      });

      it('leaves a value name its name, where a component’s name ends in the stem', async () => {
        // `error_body_on_pet` then the stem, and the stem then `On` and `PetErrorBody`, both spell `ErrorBodyOnPetErrorBody`.
        const more = { PetErrorBody: obj({ message: string }, ['message']) };
        const valued = obj({ message: string, code: { type: 'string', const: 'error_body_on_pet' } }, [
          'message',
          'code',
        ]);
        const { warnings, models } = await each(
          [based(['PetErrorBody']), based(['PetErrorBody']), onAuth, valued],
          more,
        );
        expect(warnings).toEqual([]);
        expect(models).toEqual([
          'CreatePetError400 bases [PetErrorBody] { message, code? }',
          'DeletePetError400 bases [PetErrorBody] { message, code? }',
          'ErrorBody bases [AuthError] { message, realm?, code? }',
          'ErrorBodyOnPetErrorBody bases [] { message, code }',
        ]);
      });

      it('leaves the second of two groups whose components read alike once joined', async () => {
        // `[B, CAndD]` and `[BAndC, D]` both spell `OnBAndCAndD`.
        const more = {
          B: obj({ message: string }, ['message']),
          CAndD: obj({ c: string }),
          BAndC: obj({ message: string }, ['message']),
          D: obj({ d: string }),
        };
        const { warnings, errors } = await each(
          [based(['B', 'CAndD']), based(['B', 'CAndD']), based(['BAndC', 'D']), based(['BAndC', 'D']), onAuth],
          more,
        );
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnBAndCAndD bases [B, CAndD] { message, c?, code? }',
          'deletePet 400: ErrorBodyOnBAndCAndD bases [B, CAndD] { message, c?, code? }',
          'archivePet 400: ArchivePetError400 bases [BAndC, D] { message, d?, code? }',
          'renamePet 400: RenamePetError400 bases [BAndC, D] { message, d?, code? }',
          'feedPet 400: ErrorBody bases [AuthError] { message, realm?, code? }',
        ]);
      });
    });

    describe('what the fold tells, and leaves as the parser built it', () => {
      it('leaves bodies that extend a component beside plain ones of their fields, however many', async () => {
        const { warnings, models } = await each([onPet, onPet, plain, plain]);
        expect(warnings).toEqual([
          told(
            'extends PetError { message: string, code?: string }',
            'ErrorBody',
            'the shared error body "ErrorBody" { message: string, code?: string }',
            'models "CreatePetError400", "DeletePetError400" as they are',
          ),
        ]);
        expect(models).toEqual([
          'CreatePetError400 bases [PetError] { message, code? }',
          'DeletePetError400 bases [PetError] { message, code? }',
          'ErrorBody bases [] { message, code? }',
        ]);
      });

      it('leaves bodies that extend the same components in another order', async () => {
        const { warnings, models } = await each([
          based(['Retryable', 'PetError']),
          based(['Retryable', 'PetError']),
          based(['PetError', 'Retryable']),
        ]);
        expect(warnings).toEqual([
          told(
            'extends Retryable, PetError { retryAfter?: integer, message: string, code?: string }',
            'ErrorBody',
            'the shared error body "ErrorBody" extends PetError, Retryable { message: string, retryAfter?: integer, code?: string }',
            'models "CreatePetError400", "DeletePetError400" as they are',
          ),
        ]);
        expect(models).toEqual([
          'CreatePetError400 bases [Retryable, PetError] { retryAfter?, message, code? }',
          'DeletePetError400 bases [Retryable, PetError] { retryAfter?, message, code? }',
          'ErrorBody bases [PetError, Retryable] { message, retryAfter?, code? }',
        ]);
      });

      it('leaves every body beside a component schema that holds the shared name', async () => {
        const { warnings, models } = await each([onValidation, onValidation, onPet], { ErrorBody: plain });
        expect(warnings).toHaveLength(2);
        expect(warnings.every((warning) => warning.includes('which component schema "ErrorBody"'))).toBe(true);
        // Beside the component `ErrorBody`, each body keeps the model the parser gave it.
        expect(models.map((line) => line.split(' ')[0])).toEqual([
          'ArchivePetError400',
          'CreatePetError400',
          'DeletePetError400',
        ]);
      });

      it('leaves two groups that differ in a field too', async () => {
        // `code_integer: string` and `code: integer` spell one name (#515).
        const { warnings, models } = await each([
          based(['ValidationError'], obj({ code_integer: string }, ['code_integer'])),
          based(['ValidationError'], obj({ code_integer: string }, ['code_integer'])),
          based(['PetError'], obj({ code: integer }, ['code'])),
        ]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('would be named "ErrorBodyWithCodeInteger"');
        expect(models.map((line) => line.split(' ')[0])).toEqual(['ArchivePetError400', 'ErrorBodyWithCodeInteger']);
      });

      it('tells each of two parents whose union holds variants that ask for one nested name', async () => {
        // The two parents differ only in the component a variant extends. Each has the clash the fold
        // tells of: its two variants ask for one name. Before #792 the second parent was set aside in
        // silence with the first one's name taken, so only the first was told.
        const parent = (...variants: unknown[]): Doc =>
          obj({ message: string, detail: { oneOf: variants } }, ['message', 'detail']);
        const other = obj({ other: string }, ['other']);
        const { warnings, models } = await each([
          parent(based(['Retryable']), other),
          parent(other, based(['Limited'])),
        ]);
        const name = 'ErrorBodyWithCodeRetryAfterIntegerDetailOrOtherDetailDetail';
        expect(warnings).toEqual([
          told(
            'extends Limited { retryAfter?: integer, code?: string }',
            name,
            `the shared error body "${name}" { other: string }`,
            'model "DeletePetError400DetailVariant2" as it is',
          ),
          told(
            'extends Retryable { retryAfter?: integer, code?: string }',
            name,
            `the shared error body "${name}" { other: string }`,
            'model "CreatePetError400DetailVariant1" as it is',
          ),
        ]);
        expect(models.map((line) => line.split(' ')[0])).toEqual([
          'CreatePetError400',
          'CreatePetError400Detail',
          'CreatePetError400DetailVariant1',
          'DeletePetError400',
          'DeletePetError400Detail',
          'DeletePetError400DetailVariant2',
        ]);
      });

      it('tells a body under a group that spells its components of a clash, as under any group', async () => {
        // The body on `ValidationError` holds a union of a plain variant and one on `Retryable`, of the same
        // fields. The two ask for one nested name, under the spelled name as under a plain one, and differ in
        // more than a component: one extends none. The fold tells it, and leaves the group as the parser built it.
        const reason = obj({ reason: string }, ['reason']);
        const holding = (base: string): Doc =>
          based([base], obj({ detail: { oneOf: [reason, based(['Retryable'], reason)] } }));
        const { warnings, models } = await each([holding('ValidationError'), holding('ValidationError'), onPet]);
        expect(warnings).toEqual([
          told(
            'extends Retryable { retryAfter?: integer, reason: string }',
            'ErrorBodyOnValidationErrorDetailWithReason',
            'the shared error body "ErrorBodyOnValidationErrorDetailWithReason" { reason: string }',
            'models "CreatePetError400DetailVariant2", "DeletePetError400DetailVariant2" as they are',
          ),
        ]);
        expect(models.map((line) => line.split(' ')[0])).toEqual([
          'CreatePetError400',
          'CreatePetError400Detail',
          'CreatePetError400DetailVariant2',
          'DeletePetError400',
          'DeletePetError400Detail',
          'DeletePetError400DetailVariant2',
          'ErrorBody',
        ]);
        // The same bodies with no body on `PetError`: the same warning, under the plain name.
        const plainName = await each([holding('ValidationError'), holding('ValidationError')]);
        expect(plainName.warnings).toEqual([
          told(
            'extends Retryable { retryAfter?: integer, reason: string }',
            'ErrorBodyDetailWithReason',
            'the shared error body "ErrorBodyDetailWithReason" { reason: string }',
            'models "CreatePetError400DetailVariant2", "DeletePetError400DetailVariant2" as they are',
          ),
        ]);
      });

      it('folds a body under such a group onto a component schema of its name and shape, and tells one of another shape', async () => {
        // An optional `detail` of another shape under each component: each is named from its own parent.
        const nesting = (base: string, field: string): Doc =>
          based([base], obj({ detail: obj({ [field]: string }, [field]) }));
        const bodies = [
          nesting('ValidationError', 'reason'),
          nesting('ValidationError', 'reason'),
          nesting('PetError', 'other'),
        ];
        const name = 'ErrorBodyOnValidationErrorDetailWithReason';
        expect((await each(bodies)).errors).toEqual([
          'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, detail? }',
          `    detail: ${name} bases [] { reason }`,
          'deletePet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, detail? }',
          `    detail: ${name} bases [] { reason }`,
          'archivePet 400: ErrorBody bases [PetError] { message, detail? }',
          '    detail: ErrorBodyDetailWithOther bases [] { other }',
        ]);
        // A component of the nested body's shape under that name is that body's model, as under any group.
        const same = await each(bodies, { [name]: obj({ reason: string }, ['reason']) });
        expect(same.warnings).toEqual([]);
        expect(same.models).toEqual([
          'ErrorBody bases [PetError] { message, detail? }',
          'ErrorBodyDetailWithOther bases [] { other }',
          'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, detail? }',
        ]);
        expect(
          same.spec.models.find((model) => model.name === 'ErrorBodyOnValidationError')!.fields.at(-1)!.type,
        ).toEqual({ kind: 'model', name });
        // A component of another shape under that name: the fold tells the body, since a component has a name to change.
        const other = await each(bodies, { [name]: obj({ id: string }) });
        expect(other.warnings).toEqual([
          told(
            '{ reason: string }',
            name,
            `component schema "${name}" { id?: string }`,
            'models "CreatePetError400Detail", "DeletePetError400Detail" as they are',
          ),
        ]);
        expect(other.models.map((line) => line.split(' ')[0])).toEqual([
          'CreatePetError400',
          'CreatePetError400Detail',
          'DeletePetError400',
          'DeletePetError400Detail',
          'ErrorBody',
          'ErrorBodyDetailWithOther',
        ]);
      });

      it('tells each group whose inline enum’s name is taken, the one that spells its components too', async () => {
        const listing = (base: string) => based([base], obj({ status: { type: 'integer', enum: [404, 410] } }));
        const bodies = [listing('ValidationError'), listing('ValidationError'), listing('PetError')];
        const taken = await each(bodies, { ErrorBodyStatus404Or410: { type: 'integer', enum: [1, 2] } });
        // Before #792 only the body on `PetError` was told: the fold had set the others aside before it read their enums.
        const warning = (shape: string, kept: string) =>
          `[oagen] Warning: The inline enum the shared error body ${shape} lists for "status" would be named "ErrorBodyStatus404Or410", which enum "ErrorBodyStatus404Or410" already holds — keeping ${kept}; rename one`;
        expect(taken.warnings).toEqual([
          warning(
            'extends PetError { message: string, status?: ArchivePetError400Status }',
            'model "ArchivePetError400" as it is',
          ),
          warning(
            'extends ValidationError { message: string, fields?: string[], status?: CreatePetError400Status }',
            'models "CreatePetError400", "DeletePetError400" as they are',
          ),
        ]);
        expect(taken.models.map((line) => line.split(' ')[0])).toEqual([
          'ArchivePetError400',
          'CreatePetError400',
          'DeletePetError400',
        ]);
        // Free, the name is the one enum of every body.
        const free = await each(bodies);
        expect(free.warnings).toEqual([]);
        expect(free.spec.enums.map((e) => e.name)).toEqual(['ErrorBodyStatus404Or410']);
        expect(free.models.map((line) => line.split(' ')[0])).toEqual(['ErrorBody', 'ErrorBodyOnValidationError']);
      });

      it('announces what the fold announces for any fold: a deprecated body beside a live one', async () => {
        const { warnings, models } = await each([{ ...onValidation, deprecated: true }, onValidation, onPet]);
        expect(warnings).toEqual([
          '[oagen] Warning: The shared error body "ErrorBodyOnValidationError" is declared deprecated by "CreatePetError400" and live by "DeletePetError400" — keeping it live',
        ]);
        expect(models).toEqual([
          'ErrorBody bases [PetError] { message, code? }',
          'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
        ]);
      });
    });

    describe('where the bodies stand', () => {
      const sites: Record<string, (bodies: unknown[]) => Doc> = {
        'status codes of one operation': (bodies) =>
          document(openapi, {
            '/pets': {
              post: {
                operationId: 'createPet',
                responses: {
                  ...created,
                  ...errorsOf(Object.fromEntries(bodies.map((body, i) => [String(400 + i), body]))),
                },
              },
            },
          }),
        operations: (bodies) => document(openapi, operations(bodies)),
        'a `4XX` range and status codes': ([first, ...rest]) =>
          document(openapi, {
            '/pets': {
              post: {
                operationId: 'createPet',
                responses: {
                  ...created,
                  '4XX': error(first),
                  ...errorsOf(Object.fromEntries(rest.map((body, i) => [String(400 + i), body]))),
                },
              },
            },
          }),
        'two media types of one response': ([first, second, third]) =>
          document(openapi, {
            '/pets': {
              post: {
                operationId: 'createPet',
                responses: {
                  ...created,
                  '400': {
                    description: 'Error',
                    content: { 'application/json': { schema: first }, 'application/problem+json': { schema: second } },
                  },
                  '422': error(third),
                },
              },
            },
          }),
      };
      it.each(Object.keys(sites))('folds the group at %s, in either order', async (site) => {
        for (const bodies of [
          [onValidation, onValidation, onPet],
          [onPet, onValidation, onValidation],
        ]) {
          const { warnings, models } = await read(sites[site](bodies));
          expect(warnings).toEqual([]);
          expect(models).toEqual([
            'ErrorBody bases [PetError] { message, code? }',
            'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, code? }',
          ]);
        }
      });

      it('has no clash where the other body is none the fold reads, as before', async () => {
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
        const two = pets({ '400': onValidation }, { '400': onValidation });
        const docs: Record<string, Doc> = {
          'the `default` response': document(
            openapi,
            pets({ '400': onValidation, default: onPet }, { '400': onValidation }),
          ),
          'a `components/responses` entry': document(
            openapi,
            {
              ...two,
              '/pets/{petId}/archivePet': {
                post: {
                  operationId: 'archivePet',
                  parameters: pathParameter,
                  responses: { ...noContent, '409': { $ref: '#/components/responses/Conflict' } },
                },
              },
            },
            {},
            { responses: { Conflict: error(onPet) } },
          ),
          'a callback’s response': document(openapi, {
            ...two,
            '/pets': { post: { ...(two['/pets'] as { post: Doc }).post, callbacks: callback } },
          }),
          ...(openapi === '3.1.0'
            ? {
                'a webhook’s response': document(
                  openapi,
                  two,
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
          // The two bodies the fold reads take the name their fields give.
          expect(
            errors.filter((line) => line.endsWith('ErrorBody bases [ValidationError] { message, fields?, code? }')),
            label,
          ).toHaveLength(2);
        }
      });
    });

    describe('error bodies nested under the bodies', () => {
      const parent = (detail: unknown, required = ['message', 'detail']): Doc =>
        obj({ message: string, detail }, required);
      /** A nested body that differs from its twin in a field, where the rows' differ in a component. */
      const field = (name: string): Doc => obj({ [name]: string }, [name]);

      it('folds parents whose required `detail` extends other components as it folds those whose `detail` has other fields', async () => {
        const row = await each([
          parent(based(['Retryable'])),
          parent(based(['Retryable'])),
          parent(based(['Limited'])),
        ]);
        const twin = await each([parent(field('a')), parent(field('a')), parent(field('b'))]);
        expect(row.warnings).toEqual([]);
        expect(twin.warnings).toEqual([]);
        expect(structure(row)).toEqual(structure(twin));
        expect(structure(row)).toMatchInlineSnapshot(`
          [
            "createPet 400: M1",
            "M1 { detail: M2 }",
            "M2 {  }",
            "deletePet 400: M1",
            "archivePet 400: M3",
            "M3 { detail: M4 }",
            "M4 {  }",
          ]
        `);
        expect(twin.models.map((line) => line.split(' ')[0])).toEqual([
          'ErrorBodyWithADetail',
          'ErrorBodyWithADetailDetail',
          'ErrorBodyWithBDetail',
          'ErrorBodyWithBDetailDetail',
        ]);
      });

      it('folds parents whose optional `detail` extends other components onto one model, as it does where `detail` has other fields', async () => {
        const row = await each([
          parent(based(['Retryable']), ['message']),
          parent(based(['Retryable']), ['message']),
          parent(based(['Limited']), ['message']),
        ]);
        const twin = await each([
          parent(field('a'), ['message']),
          parent(field('a'), ['message']),
          parent(field('b'), ['message']),
        ]);
        expect(row.warnings).toEqual([]);
        expect(twin.warnings).toEqual([]);
        expect(structure(row)).toEqual(structure(twin));
        expect(structure(row)).toMatchInlineSnapshot(`
          [
            "createPet 400: M1",
            "M1 { detail?: union<M2 | M3> }",
            "M2 {  }",
            "M3 {  }",
            "deletePet 400: M1",
            "archivePet 400: M1",
          ]
        `);
        // The twin, as the fold always read it: one parent, its `detail` either nested model.
        expect(twin.models).toEqual([
          'ErrorBody bases [] { message, detail? }',
          'ErrorBodyDetailWithA bases [] { a }',
          'ErrorBodyDetailWithB bases [] { b }',
        ]);
        expect(row.models).toEqual([
          'ErrorBody bases [] { message, detail? }',
          'ErrorBodyDetailOnRetryableWithCodeRetryAfterInteger bases [Retryable] { retryAfter?, code? }',
          'ErrorBodyDetailWithCodeRetryAfterInteger bases [Limited] { retryAfter?, code? }',
        ]);
      });

      it('folds the variants of a union under an optional `detail` the same way', async () => {
        const either = (first: unknown, second: unknown): Doc => parent({ oneOf: [first, second] }, ['message']);
        const row = await each([
          either(based(['Retryable']), based(['Limited'])),
          either(based(['Retryable']), based(['Limited'])),
        ]);
        const twin = await each([either(field('a'), field('b')), either(field('a'), field('b'))]);
        expect(row.warnings).toEqual([]);
        expect(twin.warnings).toEqual([]);
        expect(structure(row)).toEqual(structure(twin));
        expect(row.models).toMatchInlineSnapshot(`
          [
            "ErrorBody bases [] { message, detail? }",
            "ErrorBodyDetailOnRetryableWithCodeRetryAfterInteger bases [Retryable] { retryAfter?, code? }",
            "ErrorBodyDetailWithCodeRetryAfterInteger bases [Limited] { retryAfter?, code? }",
          ]
        `);
      });

      it('folds the variants of a union under a required `detail`, which name apart only by their components', async () => {
        const either = (first: unknown, second: unknown): Doc => parent({ oneOf: [first, second] });
        const row = await each([
          either(based(['Retryable']), based(['Limited'])),
          either(based(['Retryable']), based(['Limited'])),
        ]);
        expect(row.warnings).toEqual([]);
        expect(row.models).toMatchInlineSnapshot(`
          [
            "ErrorBodyWithCodeRetryAfterIntegerDetail bases [] { message, detail }",
            "ErrorBodyWithCodeRetryAfterIntegerDetailDetail bases [Limited] { retryAfter?, code? }",
            "ErrorBodyWithCodeRetryAfterIntegerDetailDetailOnRetryable bases [Retryable] { retryAfter?, code? }",
          ]
        `);
        // Variants that differ in a field ask for one nested name, and are left with the fold's warning, as before.
        const twin = await each([either(field('a'), field('b')), either(field('a'), field('b'))]);
        expect(twin.warnings).toHaveLength(1);
        expect(twin.warnings[0]).toContain('would be named "ErrorBodyWithADetailOrBDetailDetail"');
      });

      it('reads the components under array items and map values', async () => {
        const wraps: Record<string, (body: unknown) => unknown> = {
          items: (body) => ({ type: 'array', items: body }),
          values: (body) => ({ type: 'object', additionalProperties: body }),
        };
        for (const [label, wrap] of Object.entries(wraps)) {
          const body = (base: string): Doc =>
            obj({ message: string, details: wrap(based([base])) }, ['message', 'details']);
          const { warnings, errors, models } = await each([body('Retryable'), body('Retryable'), body('Limited')]);
          expect(warnings, label).toEqual([]);
          // Two parents and two nested bodies: no model per operation.
          expect(models, label).toHaveLength(4);
          const top = errors.filter((line) => !line.startsWith(' ')).map((line) => line.replace(/^\S+ \d+: /, ''));
          expect(top[1], label).toBe(top[0]);
          expect(top[2], label).not.toBe(top[0]);
          expect(
            models
              .map((line) => line.replace(/^\S+ /, ''))
              .filter((line) => !line.startsWith('bases []'))
              .sort(),
            label,
          ).toEqual(['bases [Limited] { retryAfter?, code? }', 'bases [Retryable] { retryAfter?, code? }']);
        }
      });

      it('folds the plain bodies nested under the groups with the bodies of their shape', async () => {
        // The items are one shape under both components, so one model, which carries every optional field.
        const listing = (base: string, optional: string): Doc =>
          based(
            [base],
            obj({ errors: { type: 'array', items: obj({ code: string, [optional]: string }, ['code']) } }, ['errors']),
          );
        const { warnings, errors } = await each([
          listing('ValidationError', 'hint'),
          listing('ValidationError', 'hint'),
          listing('PetError', 'field'),
        ]);
        expect(warnings).toEqual([]);
        expect(errors).toMatchInlineSnapshot(`
          [
            "createPet 400: ErrorBodyOnValidationErrorWithCodeErrors bases [ValidationError] { message, fields?, errors }",
            "    errors: ErrorBodyWithCodeError bases [] { code, field?, hint? }",
            "deletePet 400: ErrorBodyOnValidationErrorWithCodeErrors bases [ValidationError] { message, fields?, errors }",
            "    errors: ErrorBodyWithCodeError bases [] { code, field?, hint? }",
            "archivePet 400: ErrorBodyWithCodeErrors bases [PetError] { message, errors }",
            "    errors: ErrorBodyWithCodeError bases [] { code, field?, hint? }",
          ]
        `);
      });
    });

    describe('the bodies of such a group are in the fold again, each in the group of its shape', () => {
      const pin = (value: string): Doc => ({ type: 'string', const: value });

      it('names a plain body nested under the group from it, and prints nothing of it', async () => {
        // Before #792 the fold named such a body from its own fields, as a body nothing named reaches:
        // it asked for `ErrorBody` too, and was left with the fold's warning for a name another shape holds.
        const nesting = (base: string): Doc =>
          based([base], obj({ detail: obj({ message: string, code: string }, ['message']) }));
        const { warnings, errors } = await each([nesting('ValidationError'), nesting('ValidationError'), onPet]);
        expect(warnings).toEqual([]);
        expect(errors).toEqual([
          'createPet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, detail? }',
          '    detail: ErrorBodyOnValidationErrorDetailWithMessage bases [] { message, code? }',
          'deletePet 400: ErrorBodyOnValidationError bases [ValidationError] { message, fields?, detail? }',
          '    detail: ErrorBodyOnValidationErrorDetailWithMessage bases [] { message, code? }',
          'archivePet 400: ErrorBody bases [PetError] { message, code? }',
        ]);
        // Without the body on `PetError` the two are the same, but for the clause.
        expect((await each([nesting('ValidationError'), nesting('ValidationError')])).errors).toEqual([
          'createPet 400: ErrorBody bases [ValidationError] { message, fields?, detail? }',
          '    detail: ErrorBodyDetailWithMessage bases [] { message, code? }',
          'deletePet 400: ErrorBody bases [ValidationError] { message, fields?, detail? }',
          '    detail: ErrorBodyDetailWithMessage bases [] { message, code? }',
        ]);
        // Where the spelled name is taken, the group and the bodies under it stay as the parser built them, in silence.
        const taken = await each([nesting('ValidationError'), nesting('ValidationError'), onPet], {
          ErrorBodyOnValidationError: obj({ id: string }),
        });
        expect(taken.warnings).toEqual([]);
        expect(taken.models).toEqual([
          'CreatePetError400 bases [ValidationError] { message, fields?, detail? }',
          'CreatePetError400Detail bases [] { message, code? }',
          'DeletePetError400 bases [ValidationError] { message, fields?, detail? }',
          'DeletePetError400Detail bases [] { message, code? }',
          'ErrorBody bases [PetError] { message, code? }',
        ]);
      });

      it('reads a group that takes a nested body back from all its bodies, as without the body on the other component', async () => {
        // `{ message, code: 'y' }` under `archivePet`, and `{ message, code: 'x' }` nested under the body on `ValidationError`.
        const coded = (value: string): Doc => obj({ message: string, code: pin(value) }, ['message', 'code']);
        const nesting = based(['ValidationError'], obj({ detail: coded('x') }));
        const beside = await each([nesting, onPet, coded('y')]);
        expect(beside.warnings).toEqual([]);
        expect(beside.models).toEqual([
          'ErrorBody bases [PetError] { message, code? }',
          'ErrorBodyOnValidationError bases [ValidationError] { message, fields?, detail? }',
          'ErrorBodyWithCode bases [] { message, code }',
        ]);
        expect(beside.spec.enums.map((e) => `${e.name} [${e.values.map((v) => v.value).join(', ')}]`)).toEqual([
          'ErrorBodyCode [x, y]',
        ]);
        // Without the body on `PetError`: the same group and the same enum.
        const without = await each([nesting, coded('y')]);
        expect(without.models).toEqual([
          'ErrorBody bases [ValidationError] { message, fields?, detail? }',
          'ErrorBodyWithCode bases [] { message, code }',
        ]);
        // Before #792 the body on `PetError` took the nested body out of its group with its parent,
        // and the group was read from the one body left, as it is without the body on `ValidationError`.
        expect((await each([onPet, coded('y')])).models).toEqual([
          'ErrorBody bases [PetError] { message, code? }',
          'YErrorBody bases [] { message, code }',
        ]);
      });

      it('reads parents that pin other values as one group when their optional `detail` extends other components', async () => {
        const parent = (value: string, detail: unknown): Doc =>
          obj({ message: string, code: pin(value), detail }, ['message', 'code']);
        const row = await each([
          parent('x', based(['Retryable'])),
          parent('y', based(['Limited'])),
          parent('y', based(['Limited'])),
        ]);
        const twin = await each([
          parent('x', obj({ a: string }, ['a'])),
          parent('y', obj({ b: string }, ['b'])),
          parent('y', obj({ b: string }, ['b'])),
        ]);
        expect(row.warnings).toEqual([]);
        expect(structure(row)).toEqual(structure(twin));
        expect(row.models).toEqual([
          'ErrorBodyWithCode bases [] { message, code, detail? }',
          'ErrorBodyWithCodeDetailOnRetryableWithCodeRetryAfterInteger bases [Retryable] { retryAfter?, code? }',
          'ErrorBodyWithCodeDetailWithCodeRetryAfterInteger bases [Limited] { retryAfter?, code? }',
        ]);
        expect(twin.models).toEqual([
          'ErrorBodyWithCode bases [] { message, code, detail? }',
          'ErrorBodyWithCodeDetailWithA bases [] { a }',
          'ErrorBodyWithCodeDetailWithB bases [] { b }',
        ]);
      });
    });
  });
});
