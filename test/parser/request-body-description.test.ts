import { describe, it, expect, afterAll, vi, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { collectModelRefs, collectRequestBodyTypes, collectResponseBodyTypes } from '../../src/ir/types.js';
import type { ApiSpec, Model, Operation, TypeRef, Webhook } from '../../src/ir/types.js';

/**
 * Issue #316: a request body can be described twice — by the Request Body
 * Object's own `description` and by its schema's — and the IR kept neither
 * unless the schema was a `$ref` to a component. The Request Body Object's
 * text (else the picked schema's own) is now `requestBodyDescription` on the
 * operation and on the webhook, beside `requestBody`, as `responseDescription`
 * is for the success response; and an inline object body's model carries its
 * schema's `description`, as every other inline model already did.
 */

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function parseDocument(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-316-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return parseSpec(file);
}

const PET = {
  type: 'object',
  description: 'A pet in the shelter.',
  properties: { name: { type: 'string' } },
  required: ['name'],
};

/** An OpenAPI document (3.1 unless `openapi` says otherwise) around `paths`, with the `Pet` component and whatever else is given. */
const document = (
  paths: Record<string, unknown>,
  extra: { webhooks?: Record<string, unknown>; requestBodies?: Record<string, unknown>; openapi?: string } = {},
) => ({
  openapi: extra.openapi ?? '3.1.0',
  info: { title: 'Pets', version: '1.0.0' },
  paths,
  ...(extra.webhooks ? { webhooks: extra.webhooks } : {}),
  components: {
    schemas: { Pet: PET },
    ...(extra.requestBodies ? { requestBodies: extra.requestBodies } : {}),
  },
});

const DONE = { '204': { description: 'Done' } };

/** A POST with the given raw `requestBody` (an inline object, a `$ref`, or nothing). */
const post = (operationId: string, requestBody: unknown) => ({
  post: { operationId, ...(requestBody !== undefined ? { requestBody } : {}), responses: DONE },
});

/** A Request Body Object with one `application/json` entry of `schema`, and `description` when given. */
const jsonBody = (schema: unknown, description?: string) => ({
  ...(description !== undefined ? { description } : {}),
  content: { 'application/json': { schema } },
});

const inlineObject = (description?: string) => ({
  type: 'object',
  ...(description !== undefined ? { description } : {}),
  properties: { name: { type: 'string' } },
  required: ['name'],
});

const inlineUnion = (description?: string) => ({
  ...(description !== undefined ? { description } : {}),
  oneOf: [
    { type: 'object', properties: { person: { type: 'string' } }, required: ['person'] },
    { type: 'object', properties: { family: { type: 'string' } }, required: ['family'] },
  ],
});

const opsOf = (spec: ApiSpec): Record<string, Operation> =>
  Object.fromEntries(spec.services.flatMap((s) => s.operations).map((op) => [op.name, op]));

const modelsOf = (spec: ApiSpec): Map<string, Model> => new Map(spec.models.map((m) => [m.name, m]));

const webhooksOf = (spec: ApiSpec): Record<string, Webhook> =>
  Object.fromEntries((spec.webhooks ?? []).map((hook) => [hook.name, hook]));

/** The issue's projection of a body type: each model with its description, unions and arrays spelled out. */
function describeType(models: Map<string, Model>, type: TypeRef | undefined): string {
  if (type === undefined) return 'none';
  switch (type.kind) {
    case 'model':
      return `${type.name} (${JSON.stringify(models.get(type.name)?.description ?? null)})`;
    case 'union':
      return `union of ${type.variants.map((v) => describeType(models, v)).join(', ')}`;
    case 'array':
      return `array of ${describeType(models, type.items)}`;
    case 'nullable':
      return `nullable ${describeType(models, type.inner)}`;
    case 'enum':
      return `enum ${type.name}`;
    default:
      return 'type' in type ? `primitive ${type.type}` : type.kind;
  }
}

/** Every type an operation or webhook references: bodies of every media type, responses of every kind, parameters. */
function referencedTypes(spec: ApiSpec): TypeRef[] {
  const refs: TypeRef[] = [];
  for (const op of Object.values(opsOf(spec))) {
    if (op.requestBody) refs.push(op.requestBody);
    refs.push(...collectRequestBodyTypes(op).map(({ type }) => type));
    refs.push(...collectResponseBodyTypes(op).map(({ type }) => type));
    for (const list of [op.pathParams, op.queryParams, op.headerParams, op.cookieParams ?? []]) {
      refs.push(...list.map((p) => p.type));
    }
  }
  for (const hook of spec.webhooks ?? []) {
    if (hook.requestBody) refs.push(hook.requestBody);
    refs.push(...(hook.requestBodyContents ?? []).map(({ type }) => type));
    for (const list of [hook.headerParams, hook.queryParams, hook.cookieParams ?? []]) {
      refs.push(...list.map((p) => p.type));
    }
  }
  return refs;
}

/** Every model reference, from operations, webhooks and model fields alike, that names no model. */
function unresolvedReferences(spec: ApiSpec): string[] {
  const names = new Set(spec.models.map((m) => m.name));
  const found = new Set<string>();
  for (const ref of referencedTypes(spec))
    for (const name of collectModelRefs(ref)) if (!names.has(name)) found.add(name);
  for (const model of spec.models) {
    for (const field of model.fields) {
      for (const name of collectModelRefs(field.type))
        if (!names.has(name)) found.add(`${model.name}.${field.name} → ${name}`);
    }
  }
  return [...found].sort();
}

/** Every model that is neither a component nor referenced by any operation, webhook or model field. */
function orphanedModels(spec: ApiSpec, componentNames: string[] = ['Pet']): string[] {
  const referenced = new Set<string>();
  for (const ref of referencedTypes(spec)) for (const name of collectModelRefs(ref)) referenced.add(name);
  for (const model of spec.models) {
    for (const field of model.fields) for (const name of collectModelRefs(field.type)) referenced.add(name);
  }
  return spec.models
    .map((m) => m.name)
    .filter((name) => !componentNames.includes(name) && !referenced.has(name))
    .sort();
}

/** Nothing dangles and nothing is orphaned: a description never changes which models exist or who points at them. */
function expectSound(spec: ApiSpec): void {
  expect(unresolvedReferences(spec)).toEqual([]);
  expect(orphanedModels(spec)).toEqual([]);
}

describe('request body descriptions (issue #316)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the Request Body Object's description and an inline object schema's — the issue's exact repro", async () => {
    const spec = await parseDocument(
      document({
        '/pets': post('createPet', jsonBody(inlineObject('A pet, as it arrives.'), 'The pet to add to the shelter.')),
        '/pets/{id}': {
          put: {
            operationId: 'replacePet',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: jsonBody({ $ref: '#/components/schemas/Pet' }, 'The pet that replaces the current one.'),
            responses: DONE,
          },
        },
        '/adoptions': post(
          'adoptPet',
          jsonBody(inlineUnion('An adoption by a person or by a family.'), 'Who adopts which pet.'),
        ),
      }),
    );
    const models = modelsOf(spec);
    const ops = opsOf(spec);

    // The issue's projection, with the body's own description beside each.
    expect(
      ['createPet', 'replacePet', 'adoptPet'].map(
        (name) =>
          `${name}: ${describeType(models, ops[name].requestBody)} — ${JSON.stringify(ops[name].requestBodyDescription)}`,
      ),
    ).toEqual([
      'createPet: CreatePetRequest ("A pet, as it arrives.") — "The pet to add to the shelter."',
      'replacePet: Pet ("A pet in the shelter.") — "The pet that replaces the current one."',
      'adoptPet: union of AdoptPetRequest (null), AdoptPetRequestWithFamily (null) — "Who adopts which pet."',
    ]);
    // Both texts survive serialization, so an emitter that prints the IR sees them.
    expect(JSON.stringify(spec)).toContain('The pet to add to the shelter.');
    expect(JSON.stringify(spec)).toContain('A pet, as it arrives.');
    // Both fields are read from the same body: the primary content entry
    // shares `requestBody`'s TypeRef, so it reads the same model.
    expect(ops.createPet.requestBodyContents?.[0].type).toBe(ops.createPet.requestBody);
    expectSound(spec);
  });

  describe("the Request Body Object's own description", () => {
    it('is carried alone, on an inline object body, a $ref body and a oneOf body', async () => {
      const spec = await parseDocument(
        document({
          '/objects': post('createObject', jsonBody(inlineObject(), 'Body text.')),
          '/refs': post('createRef', jsonBody({ $ref: '#/components/schemas/Pet' }, 'Ref body text.')),
          '/unions': post('createUnion', jsonBody(inlineUnion(), 'Union body text.')),
        }),
      );
      const ops = opsOf(spec);
      const models = modelsOf(spec);

      expect(ops.createObject.requestBodyDescription).toBe('Body text.');
      // The schema said nothing, so the model is undescribed: the body's text is not copied onto it.
      expect(models.get('CreateObjectRequest')?.description).toBeUndefined();
      expect(ops.createRef.requestBodyDescription).toBe('Ref body text.');
      // The component keeps its own text; the body's does not overwrite it.
      expect(models.get('Pet')?.description).toBe('A pet in the shelter.');
      expect(ops.createUnion.requestBodyDescription).toBe('Union body text.');
      expectSound(spec);
    });

    it("wins over the picked schema's description when both have content, and the schema's stays on the model", async () => {
      const spec = await parseDocument(
        document({
          '/pets': post('createPet', jsonBody(inlineObject('Schema text.'), 'Body text.')),
          '/adoptions': post('adoptPet', jsonBody(inlineUnion('Union schema text.'), 'Union body text.')),
        }),
      );
      const ops = opsOf(spec);
      const models = modelsOf(spec);

      expect(ops.createPet.requestBodyDescription).toBe('Body text.');
      expect(models.get('CreatePetRequest')?.description).toBe('Schema text.');
      // A `oneOf` body has no model of its own, so its schema's text has
      // nowhere to go once the body's own text takes the operation field.
      expect(ops.adoptPet.requestBodyDescription).toBe('Union body text.');
      expect(JSON.stringify(spec)).not.toContain('Union schema text.');
      expectSound(spec);
    });

    it('is read after a components/requestBodies $ref is resolved, on an operation and on a webhook', async () => {
      const spec = await parseDocument(
        document(
          { '/pets': post('createPet', { $ref: '#/components/requestBodies/PetBody' }) },
          {
            requestBodies: {
              PetBody: {
                description: 'The shared pet body.',
                content: { 'application/json': { schema: inlineObject('The shared pet schema.') } },
              },
            },
            webhooks: {
              petAdopted: post('petAdopted', { $ref: '#/components/requestBodies/PetBody' }),
            },
          },
        ),
      );
      const ops = opsOf(spec);
      const models = modelsOf(spec);
      const hooks = webhooksOf(spec);

      expect(ops.createPet.requestBodyDescription).toBe('The shared pet body.');
      expect(models.get('CreatePetRequest')?.description).toBe('The shared pet schema.');
      expect(hooks.petAdopted.requestBodyDescription).toBe('The shared pet body.');
      expect(models.get('PetAdoptedPayload')?.description).toBe('The shared pet schema.');
      expectSound(spec);
    });

    describe('written beside a components/requestBodies $ref (Greptile round 1)', () => {
      const requestBodies = {
        PetBody: {
          description: 'The shared pet body.',
          content: { 'application/json': { schema: inlineObject('The shared pet schema.') } },
        },
        PetBodyAlias: { $ref: '#/components/requestBodies/PetBody', description: 'The alias text.' },
      };
      const refBody = (description?: string, name = 'PetBody') => ({
        $ref: `#/components/requestBodies/${name}`,
        ...(description !== undefined ? { description } : {}),
      });

      it("wins over the shared body's own text and its schema's, on an operation and on a webhook (OAS 3.1)", async () => {
        const spec = await parseDocument(
          document(
            { '/pets': post('createPet', refBody('Text for this operation.')) },
            { requestBodies, webhooks: { petAdopted: post('petAdopted', refBody('Text for this webhook.')) } },
          ),
        );
        const op = opsOf(spec).createPet;
        const hook = webhooksOf(spec).petAdopted;
        const models = modelsOf(spec);

        expect(op.requestBodyDescription).toBe('Text for this operation.');
        expect(hook.requestBodyDescription).toBe('Text for this webhook.');
        // The shared body is still read for everything else: its schema types the body and describes the model.
        expect(describeType(models, op.requestBody)).toBe('CreatePetRequest ("The shared pet schema.")');
        expect(describeType(models, hook.requestBody)).toBe('PetAdoptedPayload ("The shared pet schema.")');
        expect(JSON.stringify(spec)).not.toContain('The shared pet body.');
        expectSound(spec);
      });

      it('lets the outermost text along a chain win, and falls through a blank one to the shared body’s', async () => {
        const spec = await parseDocument(
          document(
            {
              '/outer': post('createOuter', refBody('Outer text.', 'PetBodyAlias')),
              '/inner': post('createInner', refBody(undefined, 'PetBodyAlias')),
              '/blank': post('createBlank', refBody('   ')),
            },
            { requestBodies },
          ),
        );
        const ops = opsOf(spec);

        expect(ops.createOuter.requestBodyDescription).toBe('Outer text.');
        expect(ops.createInner.requestBodyDescription).toBe('The alias text.');
        expect(ops.createBlank.requestBodyDescription).toBe('The shared pet body.');
        expectSound(spec);
      });

      it('is ignored in an OAS 3.0 document, where nothing beside a $ref is read', async () => {
        const spec = await parseDocument(
          document(
            { '/pets': post('createPet', refBody('Text for this operation.')) },
            { requestBodies, openapi: '3.0.3' },
          ),
        );

        expect(opsOf(spec).createPet.requestBodyDescription).toBe('The shared pet body.');
        expect(JSON.stringify(spec)).not.toContain('Text for this operation.');
      });
    });

    it('is carried when none of the body’s media types is read as requestBody, beside the warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const spec = await parseDocument(
        document({
          '/pets': post('createPet', {
            description: 'An XML pet.',
            content: { 'application/xml': { schema: inlineObject('The XML schema.') } },
          }),
        }),
      );
      const op = opsOf(spec).createPet;

      expect(op.requestBody).toBeUndefined();
      expect(op.requestBodyDescription).toBe('An XML pet.');
      // The secondary entry's model is described by its own schema, as before.
      expect(modelsOf(spec).get('CreatePetApplicationXmlRequest')?.description).toBe('The XML schema.');
      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
        expect.stringContaining('Request body of createPet is not read as requestBody'),
      ]);
      expectSound(spec);
    });

    it('is not borrowed from an unread schema: a body read from no media type carries its own text only', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const spec = await parseDocument(
        document({
          '/pets': post('createPet', {
            content: { 'application/xml': { schema: inlineObject('The XML schema.') } },
          }),
        }),
      );
      const op = opsOf(spec).createPet;

      expect(op.requestBody).toBeUndefined();
      expect(op).not.toHaveProperty('requestBodyDescription');
      expectSound(spec);
    });
  });

  describe("the picked schema's own description, when the body declares none", () => {
    it('describes an inline object body on the operation and on its model', async () => {
      const spec = await parseDocument(
        document({ '/pets': post('createPet', jsonBody(inlineObject('A pet, as it arrives.'))) }),
      );
      const op = opsOf(spec).createPet;

      expect(op.requestBodyDescription).toBe('A pet, as it arrives.');
      expect(modelsOf(spec).get('CreatePetRequest')?.description).toBe('A pet, as it arrives.');
      expectSound(spec);
    });

    it('describes a oneOf, an array and a primitive body on the operation alone, and an inline enum body on its enum too', async () => {
      const spec = await parseDocument(
        document({
          '/unions': post('createUnion', jsonBody(inlineUnion('Union text.'))),
          '/arrays': post(
            'createArray',
            jsonBody({ type: 'array', description: 'Array text.', items: inlineObject() }),
          ),
          '/texts': post('createText', {
            content: { 'text/plain': { schema: { type: 'string', description: 'Primitive text.' } } },
          }),
          '/modes': post('createMode', jsonBody({ type: 'string', description: 'Enum text.', enum: ['a', 'b'] })),
        }),
      );
      const ops = opsOf(spec);
      const models = modelsOf(spec);

      expect(ops.createUnion.requestBodyDescription).toBe('Union text.');
      expect(describeType(models, ops.createUnion.requestBody)).toBe(
        'union of CreateUnionRequest (null), CreateUnionRequestWithFamily (null)',
      );
      expect(ops.createArray.requestBodyDescription).toBe('Array text.');
      // The items schema said nothing of its own.
      expect(describeType(models, ops.createArray.requestBody)).toBe('array of CreateArrayRequest (null)');
      expect(ops.createText.requestBodyDescription).toBe('Primitive text.');
      expect(ops.createText.requestBody).toEqual({ kind: 'primitive', type: 'string' });
      expect(ops.createMode.requestBodyDescription).toBe('Enum text.');
      expect(ops.createMode.requestBody).toMatchObject({ kind: 'enum', name: 'CreateModeRequest' });
      // The enum lifted from the inline schema carries the schema's text too (issue #351).
      expect(spec.enums.find((e) => e.name === 'CreateModeRequest')?.description).toBe('Enum text.');
      expectSound(spec);
    });

    it('reads a description written beside a $ref, and not the component’s own through a bare one', async () => {
      const spec = await parseDocument(
        document({
          '/sibling': post(
            'createSibling',
            jsonBody({ $ref: '#/components/schemas/Pet', description: 'Sibling text.' }),
          ),
          '/bare': post('createBare', jsonBody({ $ref: '#/components/schemas/Pet' })),
        }),
      );
      const ops = opsOf(spec);

      expect(ops.createSibling.requestBodyDescription).toBe('Sibling text.');
      expect(ops.createSibling.requestBody).toEqual({ kind: 'model', name: 'Pet' });
      // The component's text is on the model, read through `requestBody`.
      expect(ops.createBare).not.toHaveProperty('requestBodyDescription');
      expect(modelsOf(spec).get('Pet')?.description).toBe('A pet in the shelter.');
      expectSound(spec);
    });

    it('keeps a nullable wrapper’s text on the operation and gives it to the model built from the object branch, as to an enum lifted from it (#352 round 3)', async () => {
      const spec = await parseDocument(
        document({
          '/pets': post(
            'createPet',
            jsonBody({
              description: 'Wrapper text.',
              oneOf: [inlineObject('Branch text.'), { type: 'null' }],
            }),
          ),
        }),
      );
      const op = opsOf(spec).createPet;
      const models = modelsOf(spec);

      expect(op.requestBodyDescription).toBe('Wrapper text.');
      // The null branch makes the body nullable; the object branch is built as
      // the one variant, and the collapsed wrapper's text is the model's by
      // the one wrapper rule (`withWrapperDocs`), as it is an enum's lifted
      // from the same wrapper; the branch's own counts only when the wrapper
      // has none.
      expect(describeType(models, op.requestBody)).toBe('nullable union of CreatePetRequest ("Wrapper text.")');
      expectSound(spec);
    });

    it('reads a collapsed wrapper by the rule its enum and model follow: its own text, else its branch’s — the issue’s repro (#445)', async () => {
      const objectBranch = { type: 'object', description: 'A note.', properties: { text: { type: 'string' } } };
      const bodies: Record<string, unknown> = {
        allOf: { allOf: [{ type: 'string', description: 'Note text.' }] },
        array: {
          oneOf: [
            { type: 'array', items: { type: 'string' }, description: 'Tags, or null to clear.' },
            { type: 'null' },
          ],
        },
        object: { oneOf: [objectBranch, { type: 'null' }] },
        objectBoth: { description: 'The note to add, or null.', oneOf: [objectBranch, { type: 'null' }] },
        string: { oneOf: [{ type: 'string', description: 'Note text, or null to clear.' }, { type: 'null' }] },
        typeList: { type: ['string', 'null'], description: 'Note text, or null to clear.' },
      };
      const spec = await parseDocument(
        document(
          Object.fromEntries(
            Object.entries(bodies).map(([name, schema]) => [
              `/${name}`,
              post(`add${name[0].toUpperCase()}${name.slice(1)}`, jsonBody(schema)),
            ]),
          ),
        ),
      );
      const ops = opsOf(spec);
      const models = modelsOf(spec);

      expect(Object.fromEntries(Object.entries(ops).map(([name, op]) => [name, op.requestBodyDescription]))).toEqual({
        addAllOf: 'Note text.',
        addArray: 'Tags, or null to clear.',
        addObject: 'A note.',
        addObjectBoth: 'The note to add, or null.',
        addString: 'Note text, or null to clear.',
        addTypeList: 'Note text, or null to clear.',
      });
      // The model built from an object branch reads the same text by the same rule.
      expect(describeType(models, ops.addObject.requestBody)).toBe('nullable union of AddObjectRequest ("A note.")');
      expect(describeType(models, ops.addObjectBoth.requestBody)).toBe(
        'nullable union of AddObjectBothRequest ("The note to add, or null.")',
      );
      // The text moved, not the types.
      expect(ops.addAllOf.requestBody).toEqual({ kind: 'primitive', type: 'string' });
      expect(ops.addString.requestBody).toEqual(ops.addTypeList.requestBody);
      expect(describeType(models, ops.addArray.requestBody)).toBe('nullable array of primitive string');
      expectSound(spec);
    });

    it('reads nested wrappers outermost-first, never follows a $ref branch, and reads no variant of a real union (#445)', async () => {
      const spec = await parseDocument(
        document(
          {
            // The innermost text counts when no wrapper has any.
            '/inner': post(
              'createInner',
              jsonBody({ oneOf: [{ allOf: [{ type: 'string', description: 'Inner.' }] }, { type: 'null' }] }),
            ),
            // A middle wrapper's text wins over the branch's.
            '/middle': post(
              'createMiddle',
              jsonBody({
                allOf: [
                  { description: 'Middle.', oneOf: [{ type: 'string', description: 'Inner.' }, { type: 'null' }] },
                ],
              }),
            ),
            // Blank wrapper text is no text: the branch's counts.
            '/blank': post(
              'createBlank',
              jsonBody({ description: '  ', oneOf: [{ type: 'string', description: 'Branch.' }, { type: 'null' }] }),
            ),
            // A `$ref` branch's component text stays on its model; text beside the `$ref` is read.
            '/ref': post('createRef', jsonBody({ oneOf: [{ $ref: '#/components/schemas/Pet' }, { type: 'null' }] })),
            '/sibling': post(
              'createSibling',
              jsonBody({ oneOf: [{ $ref: '#/components/schemas/Pet', description: 'Beside.' }, { type: 'null' }] }),
            ),
            // A union of several variants is no wrapper: no variant's text is the body's.
            '/union': post(
              'createUnion',
              jsonBody({
                oneOf: [
                  { type: 'string', description: 'A string.' },
                  { type: 'integer', description: 'An integer.' },
                  { type: 'null' },
                ],
              }),
            ),
          },
          {
            webhooks: {
              noteAdded: post(
                'noteAdded',
                jsonBody({ oneOf: [{ type: 'string', description: 'Payload branch.' }, { type: 'null' }] }),
              ),
            },
          },
        ),
      );
      const ops = opsOf(spec);

      expect(ops.createInner.requestBodyDescription).toBe('Inner.');
      expect(ops.createMiddle.requestBodyDescription).toBe('Middle.');
      expect(ops.createBlank.requestBodyDescription).toBe('Branch.');
      expect(ops.createRef).not.toHaveProperty('requestBodyDescription');
      expect(ops.createRef.requestBody).toEqual({ kind: 'nullable', inner: { kind: 'model', name: 'Pet' } });
      expect(ops.createSibling.requestBodyDescription).toBe('Beside.');
      expect(ops.createUnion).not.toHaveProperty('requestBodyDescription');
      // A webhook's payload is read by the same function.
      expect(webhooksOf(spec).noteAdded.requestBodyDescription).toBe('Payload branch.');
      expectSound(spec);
    });

    it('reads through a single-member oneOf or anyOf too, as the enum lifted from its variant does, and its allOf twin stays the same (#445 review)', async () => {
      const objectVariant = { type: 'object', description: 'Obj.', properties: { text: { type: 'string' } } };
      const bodies: Record<string, unknown> = {
        // The review's three cases, each beside its `allOf` twin.
        nullableOneOf: { anyOf: [{ oneOf: [{ type: 'string', description: 'Note text.' }] }, { type: 'null' }] },
        nullableAllOf: { anyOf: [{ allOf: [{ type: 'string', description: 'Note text.' }] }, { type: 'null' }] },
        oneOfEnum: { oneOf: [{ type: 'string', enum: ['draft', 'final'], description: 'Note state.' }] },
        allOfEnum: { allOf: [{ type: 'string', enum: ['draft', 'final'], description: 'Note state.' }] },
        oneOfObject: { oneOf: [objectVariant] },
        allOfObject: { allOf: [objectVariant] },
        // The wrapper's own text wins, under an `anyOf` as under a `oneOf`.
        anyOfBoth: { description: 'Wrapper.', anyOf: [{ type: 'string', description: 'Variant.' }] },
        // A `$ref` variant's component text stays on its model; text beside the `$ref` is read.
        oneOfRef: { oneOf: [{ $ref: '#/components/schemas/Pet' }] },
        oneOfRefBeside: { oneOf: [{ $ref: '#/components/schemas/Pet', description: 'Beside.' }] },
        // A `oneOf` of consts read as an enum declares the members itself: its variant's text documents one value.
        constEnum: { enum: ['a'], oneOf: [{ const: 'a', description: 'The a.' }] },
      };
      const spec = await parseDocument(
        document(
          Object.fromEntries(
            Object.entries(bodies).map(([name, schema]) => [
              `/${name}`,
              post(`add${name[0].toUpperCase()}${name.slice(1)}`, jsonBody(schema)),
            ]),
          ),
        ),
      );
      const ops = opsOf(spec);
      const models = modelsOf(spec);

      expect(Object.fromEntries(Object.entries(ops).map(([name, op]) => [name, op.requestBodyDescription]))).toEqual({
        addNullableOneOf: 'Note text.',
        addNullableAllOf: 'Note text.',
        addOneOfEnum: 'Note state.',
        addAllOfEnum: 'Note state.',
        addOneOfObject: 'Obj.',
        addAllOfObject: 'Obj.',
        addAnyOfBoth: 'Wrapper.',
        addOneOfRef: undefined,
        addOneOfRefBeside: 'Beside.',
        addConstEnum: undefined,
      });
      expect(ops.addOneOfRef).not.toHaveProperty('requestBodyDescription');
      expect(ops.addConstEnum).not.toHaveProperty('requestBodyDescription');
      // The enum lifted from the variant and the model built from it carry the same text.
      expect(spec.enums.find((e) => e.name === 'AddOneOfEnumRequest')?.description).toBe('Note state.');
      expect(describeType(models, ops.addOneOfObject.requestBody)).toBe('union of AddOneOfObjectRequest ("Obj.")');
      expect(models.get('Pet')?.description).toBe('A pet in the shelter.');
      // Only the text moved: a single-member oneOf is still a union of one variant.
      expect(ops.addNullableOneOf.requestBody).toEqual({
        kind: 'nullable',
        inner: { kind: 'union', variants: [{ kind: 'primitive', type: 'string' }], compositionKind: 'oneOf' },
      });
      expect(ops.addNullableAllOf.requestBody).toEqual({
        kind: 'nullable',
        inner: { kind: 'primitive', type: 'string' },
      });
      expect(ops.addOneOfEnum.requestBody).toEqual({
        kind: 'union',
        variants: [{ kind: 'enum', name: 'AddOneOfEnumRequest', values: ['draft', 'final'] }],
        compositionKind: 'oneOf',
      });
      expectSound(spec);
    });

    it('keeps a flattened discriminated union’s text on the operation and on the flattened model', async () => {
      const spec = await parseDocument(
        document({
          '/pets': post(
            'createPet',
            jsonBody({
              description: 'Either kind of pet.',
              discriminator: { propertyName: 'kind' },
              oneOf: [
                {
                  type: 'object',
                  properties: { kind: { const: 'cat' }, lives: { type: 'integer' } },
                  required: ['kind'],
                },
                {
                  type: 'object',
                  properties: { kind: { const: 'dog' }, tricks: { type: 'integer' } },
                  required: ['kind'],
                },
              ],
            }),
          ),
        }),
      );
      const op = opsOf(spec).createPet;
      const models = modelsOf(spec);

      expect(op.requestBodyDescription).toBe('Either kind of pet.');
      expect(describeType(models, op.requestBody)).toBe('CreatePetRequest ("Either kind of pet.")');
      expect(models.get('CreatePetRequest')?.fields.map((f) => f.name)).toEqual(['kind', 'lives', 'tricks']);
      expectSound(spec);
    });

    it('is read from the picked entry only, never from a secondary media type’s schema', async () => {
      const spec = await parseDocument(
        document({
          '/pets': post('createPet', {
            content: {
              'text/csv': {
                schema: { type: 'object', description: 'CSV text.', properties: { row: { type: 'string' } } },
              },
              'application/json': { schema: inlineObject() },
            },
          }),
        }),
      );
      const op = opsOf(spec).createPet;
      const models = modelsOf(spec);

      // JSON wins the fixed-order pick; its schema says nothing, and the CSV schema's text is not borrowed.
      expect(op.requestBodyContentType).toBe('application/json');
      expect(op).not.toHaveProperty('requestBodyDescription');
      expect(models.get('CreatePetRequest')?.description).toBeUndefined();
      // The secondary entry's model keeps its own schema's text, as before.
      expect(models.get('CreatePetTextCsvRequest')?.description).toBe('CSV text.');
      expectSound(spec);
    });
  });

  describe('absence', () => {
    it('omits the field when neither the body nor its schema has non-whitespace content', async () => {
      const spec = await parseDocument(
        document({
          '/blank': post('createBlank', jsonBody(inlineObject('   '), ' \n')),
          '/empty': post('createEmpty', jsonBody(inlineObject(''), '')),
          '/none': post('createNone', jsonBody(inlineObject())),
          '/bodiless': post('createBodiless', undefined),
        }),
      );
      const ops = opsOf(spec);

      for (const name of ['createBlank', 'createEmpty', 'createNone', 'createBodiless']) {
        expect(ops[name], name).not.toHaveProperty('requestBodyDescription');
      }
      expect(ops.createBodiless.requestBody).toBeUndefined();
      expectSound(spec);
    });

    it('keeps the text verbatim, surrounding whitespace included', async () => {
      const spec = await parseDocument(
        document({ '/pets': post('createPet', jsonBody(inlineObject(), '  The pet.\n')) }),
      );

      expect(opsOf(spec).createPet.requestBodyDescription).toBe('  The pet.\n');
    });
  });

  describe('on a webhook', () => {
    it("carries the payload's Request Body Object description, else its picked schema's, as an operation does", async () => {
      const spec = await parseDocument(
        document(
          {},
          {
            webhooks: {
              petAdopted: post('petAdopted', jsonBody(inlineObject('Payload schema text.'), 'Payload body text.')),
              petLost: post('petLost', jsonBody(inlineUnion('Lost union text.'))),
              petFound: post('petFound', jsonBody(inlineObject('Found schema text.'))),
              petSeen: post('petSeen', jsonBody({ $ref: '#/components/schemas/Pet' })),
              petHeard: post('petHeard', jsonBody(inlineObject())),
            },
          },
        ),
      );
      const hooks = webhooksOf(spec);
      const models = modelsOf(spec);

      expect(hooks.petAdopted.requestBodyDescription).toBe('Payload body text.');
      expect(models.get('PetAdoptedPayload')?.description).toBe('Payload schema text.');
      expect(hooks.petLost.requestBodyDescription).toBe('Lost union text.');
      expect(describeType(models, hooks.petLost.requestBody)).toBe(
        'union of PetLostPayload (null), PetLostPayloadWithFamily (null)',
      );
      expect(hooks.petFound.requestBodyDescription).toBe('Found schema text.');
      expect(models.get('PetFoundPayload')?.description).toBe('Found schema text.');
      expect(hooks.petSeen).not.toHaveProperty('requestBodyDescription');
      expect(hooks.petHeard).not.toHaveProperty('requestBodyDescription');
      expectSound(spec);
    });

    it('describes a secondary media type’s payload model by its own schema and the webhook by the body', async () => {
      const spec = await parseDocument(
        document(
          {},
          {
            webhooks: {
              petAdopted: post('petAdopted', {
                description: 'Webhook body text.',
                content: {
                  'application/json': { schema: inlineObject('JSON payload text.') },
                  'text/csv': {
                    schema: {
                      type: 'object',
                      description: 'CSV payload text.',
                      properties: { row: { type: 'string' } },
                    },
                  },
                },
              }),
            },
          },
        ),
      );
      const hook = webhooksOf(spec).petAdopted;
      const models = modelsOf(spec);

      expect(hook.requestBodyDescription).toBe('Webhook body text.');
      expect(hook.requestBodyContentTypes).toEqual(['application/json', 'text/csv']);
      expect(models.get('PetAdoptedPayload')?.description).toBe('JSON payload text.');
      expect(models.get('PetAdoptedTextCsvPayload')?.description).toBe('CSV payload text.');
      expectSound(spec);
    });
  });

  /**
   * Issue #535: `unwrapCollapsedWrappers` stripped a nullable `oneOf`/`anyOf`
   * before asking whether the union is a `oneOf`/`anyOf` of consts read as
   * an enum — which an `enum:` list beside a single const makes it — so for
   * `{ enum: ['draft', null], anyOf: [{ const: 'draft', description }, { type: 'null' }] }`
   * it read the lone const and the text documenting that one value became
   * the body's. The type builder decides the enum first, so the model side
   * now does too (`nullableUnionBranch`): such a union is the schema that
   * declares the members, nullable or not, and its own text alone is read.
   */
  describe('#535', () => {
    /** A member as the issue prints it: its value and its text, the emitted name aside. */
    const memberText = ({ value, description }: { value: string | number; description?: string }) => ({
      value,
      ...(description !== undefined ? { description } : {}),
    });

    /** The OAS 3.1 and 3.0 spellings of a string const variant and of a `null` variant. */
    const spellings = {
      '3.1.0': {
        constOf: (value: string, description: string) => ({ const: value, description }),
        nul: { type: 'null' },
      },
      '3.0.3': {
        constOf: (value: string, description: string) => ({ enum: [value], description }),
        nul: { enum: [null] },
      },
    } as const;

    for (const [openapi, { constOf, nul }] of Object.entries(spellings)) {
      describe(`OAS ${openapi}`, () => {
        // The issue's two documents: one const beside `null` and an `enum:` list, and two consts beside `null`.
        const enumList = { enum: ['draft', null], anyOf: [constOf('draft', 'Only drafts are accepted.'), nul] };
        const twoConsts = { anyOf: [constOf('draft', 'A draft.'), constOf('final', 'A final note.'), nul] };
        // A genuine nullable wrapper around an object: still unwrapped, its branch's text read.
        const nullableObject = {
          anyOf: [{ type: 'object', description: 'A note.', properties: { text: { type: 'string' } } }, nul],
        };

        it('reads no variant of a nullable const union read as an enum: the issue’s two documents', async () => {
          const spec = await parseDocument(
            document(
              {
                '/enum-list': post('addEnumList', jsonBody(enumList)),
                '/two-consts': post('addTwoConsts', jsonBody(twoConsts)),
                '/control': post('addControl', jsonBody(nullableObject)),
              },
              { openapi },
            ),
          );
          const ops = opsOf(spec);
          const models = modelsOf(spec);
          const enums = new Map(spec.enums.map((e) => [e.name, e]));

          // Neither body has text of its own: the variant's documents one member, not the body.
          expect(ops.addEnumList).not.toHaveProperty('requestBodyDescription');
          expect(ops.addTwoConsts).not.toHaveProperty('requestBodyDescription');
          // Both bodies are the nullable enum they were, and each member keeps its text.
          expect(ops.addEnumList.requestBody).toEqual({
            kind: 'nullable',
            inner: { kind: 'enum', name: 'AddEnumListRequest', values: ['draft'] },
          });
          expect(ops.addTwoConsts.requestBody).toEqual({
            kind: 'nullable',
            inner: { kind: 'enum', name: 'AddTwoConstsRequest', values: ['draft', 'final'] },
          });
          expect(enums.get('AddEnumListRequest')).not.toHaveProperty('description');
          expect(enums.get('AddEnumListRequest')?.values.map(memberText)).toEqual([
            { value: 'draft', description: 'Only drafts are accepted.' },
          ]);
          expect(enums.get('AddTwoConstsRequest')).not.toHaveProperty('description');
          expect(enums.get('AddTwoConstsRequest')?.values.map(memberText)).toEqual([
            { value: 'draft', description: 'A draft.' },
            { value: 'final', description: 'A final note.' },
          ]);
          // The control: a nullable wrapper around an object still unwraps to its branch's text.
          expect(ops.addControl.requestBodyDescription).toBe('A note.');
          expect(describeType(models, ops.addControl.requestBody)).toBe('nullable AddControlRequest ("A note.")');
          expectSound(spec);
        });

        it('reads the enum schema’s own text when it has some, under oneOf as under anyOf, and through a wrapper around it', async () => {
          const spec = await parseDocument(
            document(
              {
                // The schema that declares the members documents itself: its text is the body's and the enum's.
                '/own': post('addOwn', jsonBody({ description: 'The state to set.', ...enumList })),
                '/one-of': post(
                  'addOneOf',
                  jsonBody({ enum: ['draft', null], oneOf: [constOf('draft', 'Only drafts are accepted.'), nul] }),
                ),
                // A nullable wrapper around the enum unwraps to it, and stops there: the member's text is never read.
                '/wrapped': post(
                  'addWrapped',
                  jsonBody({
                    anyOf: [{ enum: ['draft'], anyOf: [constOf('draft', 'Only drafts are accepted.')] }, nul],
                  }),
                ),
                '/wrapped-text': post(
                  'addWrappedText',
                  jsonBody({
                    description: 'Outer.',
                    anyOf: [{ enum: ['draft'], anyOf: [constOf('draft', 'Only drafts are accepted.')] }, nul],
                  }),
                ),
              },
              { openapi },
            ),
          );
          const ops = opsOf(spec);
          const enums = new Map(spec.enums.map((e) => [e.name, e]));

          expect(ops.addOwn.requestBodyDescription).toBe('The state to set.');
          expect(enums.get('AddOwnRequest')?.description).toBe('The state to set.');
          expect(enums.get('AddOwnRequest')?.values.map(memberText)).toEqual([
            { value: 'draft', description: 'Only drafts are accepted.' },
          ]);
          expect(ops.addOneOf).not.toHaveProperty('requestBodyDescription');
          expect(ops.addOneOf.requestBody).toEqual({
            kind: 'nullable',
            inner: { kind: 'enum', name: 'AddOneOfRequest', values: ['draft'] },
          });
          expect(ops.addWrapped).not.toHaveProperty('requestBodyDescription');
          expect(ops.addWrapped.requestBody).toEqual({
            kind: 'nullable',
            inner: { kind: 'enum', name: 'AddWrappedRequest', values: ['draft'] },
          });
          expect(enums.get('AddWrappedRequest')?.values.map(memberText)).toEqual([
            { value: 'draft', description: 'Only drafts are accepted.' },
          ]);
          expect(ops.addWrappedText.requestBodyDescription).toBe('Outer.');
          expect(enums.get('AddWrappedTextRequest')?.description).toBe('Outer.');
          expectSound(spec);
        });

        it('reads a webhook payload by the same rule, and a response field with the same schema keeps no text either', async () => {
          const spec = await parseDocument(
            document(
              {
                '/notes': {
                  post: {
                    operationId: 'addNote',
                    requestBody: jsonBody(nullableObject),
                    responses: {
                      '200': {
                        description: 'The note',
                        content: {
                          'application/json': {
                            schema: { type: 'object', properties: { id: { type: 'string' }, state: enumList } },
                          },
                        },
                      },
                    },
                  },
                },
              },
              { openapi, webhooks: { noteAdded: post('noteAdded', jsonBody(enumList)) } },
            ),
          );
          const hook = webhooksOf(spec).noteAdded;
          const models = modelsOf(spec);
          const enums = new Map(spec.enums.map((e) => [e.name, e]));

          expect(hook).not.toHaveProperty('requestBodyDescription');
          expect(hook.requestBody).toEqual({
            kind: 'nullable',
            inner: { kind: 'enum', name: 'NoteAddedPayload', values: ['draft'] },
          });
          expect(enums.get('NoteAddedPayload')).not.toHaveProperty('description');
          expect(enums.get('NoteAddedPayload')?.values.map(memberText)).toEqual([
            { value: 'draft', description: 'Only drafts are accepted.' },
          ]);
          // The field typed by the same schema: no text of its own, the enum lifted from it without one, the member with its.
          const state = models.get('AddNoteResponse')?.fields.find((f) => f.name === 'state');
          expect(state?.description).toBeUndefined();
          expect(state?.type).toEqual({
            kind: 'nullable',
            inner: { kind: 'enum', name: 'AddNoteResponseState', values: ['draft'] },
          });
          expect(enums.get('AddNoteResponseState')).not.toHaveProperty('description');
          expect(enums.get('AddNoteResponseState')?.values.map(memberText)).toEqual([
            { value: 'draft', description: 'Only drafts are accepted.' },
          ]);
          // The operation's own nullable object body is unwrapped as before, and its response is the field's model.
          const op = opsOf(spec).addNote;
          expect(op.requestBodyDescription).toBe('A note.');
          expect(op.response).toEqual({ kind: 'model', name: 'AddNoteResponse' });
          // `referencedTypes` reads no primary response, so the response model is excused by name.
          expect(unresolvedReferences(spec)).toEqual([]);
          expect(orphanedModels(spec, ['Pet', 'AddNoteResponse'])).toEqual([]);
        });

        // Review: `nullableUnionBranch` gives no branch under an `allOf`
        // beside the union either, so the request-body builder tells a
        // nullable `oneOf` wrapper only where there is none (`nullableWrapper`).
        // A typing union beside a typing `allOf` is one more member of it at
        // every site (#398), so beside a `$ref` the body is the merged model
        // the same schema is on a field; beside an `allOf` of a typeless
        // member, which types nothing, the `oneOf` is built as written, the
        // `allOf` aside, as it was before #535 — unless it is a `oneOf` of
        // consts read as an enum, which is the enum the same schema is on a
        // field, the typeless `allOf` aside (#603).
        it('builds a nullable oneOf beside a typing allOf as the merged model, and beside a typeless allOf as the union of one variant it was (#398)', async () => {
          const nickname = { type: 'object', properties: { nickname: { type: 'string' } } };
          const spec = await parseDocument(
            document(
              {
                '/ref': post(
                  'addRef',
                  jsonBody({ allOf: [{ $ref: '#/components/schemas/Pet' }], oneOf: [nickname, nul] }),
                ),
                '/text': post('addText', jsonBody({ allOf: [{ description: 'A pet.' }], oneOf: [nickname, nul] })),
                '/enum': post(
                  'addEnum',
                  jsonBody({
                    allOf: [{ description: 'A pet.' }],
                    enum: ['draft', null],
                    oneOf: [constOf('draft', 'Only drafts are accepted.'), nul],
                  }),
                ),
              },
              { openapi },
            ),
          );
          const ops = opsOf(spec);
          const models = modelsOf(spec);

          // An `allOf` of a `$ref` with the union beside it: the union is one
          // more member (#398), so the body is the merged model of the
          // component and the one variant — its `null` set aside beside an
          // object member — as the same schema on a field is.
          expect(ops.addRef.requestBody).toEqual({ kind: 'model', name: 'AddRefRequest' });
          expect(models.get('AddRefRequest')?.fields.map((f) => f.name)).toEqual(['name', 'nickname']);
          expect(ops.addRef).not.toHaveProperty('requestBodyDescription');
          // An `allOf` of text alone: the same union, not the collapsed model.
          expect(ops.addText.requestBody).toEqual({
            kind: 'nullable',
            inner: { kind: 'union', variants: [{ kind: 'model', name: 'AddTextRequest' }], compositionKind: 'oneOf' },
          });
          expect(models.get('AddTextRequest')?.fields.map((f) => f.name)).toEqual(['nickname']);
          expect(ops.addText).not.toHaveProperty('requestBodyDescription');
          // The #535 shape beside a typeless `allOf`: the nullable enum the
          // same schema is on a field, the `allOf` typing nothing (#603: it
          // was built as a union of the one literal, the member's text lost).
          expect(ops.addEnum.requestBody).toEqual({
            kind: 'nullable',
            inner: { kind: 'enum', name: 'AddEnumRequest', values: ['draft'] },
          });
          expect(spec.enums.find((e) => e.name === 'AddEnumRequest')?.values).toEqual([
            { name: 'DRAFT', value: 'draft', description: 'Only drafts are accepted.' },
          ]);
          expect(ops.addEnum).not.toHaveProperty('requestBodyDescription');
          expectSound(spec);
        });
      });
    }

    it('reads a type list beside the union as the same nullable enum (OAS 3.1)', async () => {
      const spec = await parseDocument(
        document({
          '/notes': post(
            'addNote',
            jsonBody({
              type: ['string', 'null'],
              enum: ['draft', null],
              anyOf: [{ const: 'draft', description: 'Only drafts are accepted.' }, { type: 'null' }],
            }),
          ),
        }),
      );
      const op = opsOf(spec).addNote;

      expect(op).not.toHaveProperty('requestBodyDescription');
      expect(op.requestBody).toEqual({
        kind: 'nullable',
        inner: { kind: 'enum', name: 'AddNoteRequest', values: ['draft'] },
      });
      expect(spec.enums.find((e) => e.name === 'AddNoteRequest')?.values.map(memberText)).toEqual([
        { value: 'draft', description: 'Only drafts are accepted.' },
      ]);
      expectSound(spec);
    });
  });
});
