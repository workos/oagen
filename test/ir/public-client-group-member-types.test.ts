import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import { collectReferencedNames } from '../../src/engine/generate-files.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { walkTypeRef } from '../../src/ir/types.js';
import type { ApiSpec, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * G28 (follow-up of #822), on the public-client surface. The parser and the
 * run ask one function for the field of the body that a member of a body
 * group names (`declaredBodyField`). So the run reads a member again for
 * each body, as the parser does:
 *
 * - an `anyOf` body (before, each member was a `string`, and stayed one);
 * - a body that is one model, when the run drops the media type that
 *   `requestBody` was read from (before, the member kept the type of the
 *   dropped body).
 *
 * And no member of a group of the surface names a type that the surface
 * does not hold.
 */

// The OpenAPI version changes no result of these tests. They run for one version.
const VERSIONS = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const MULTIPART_TYPE = 'multipart/form-data';
const MARK = { 'x-public-client': true };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g28-surface-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await parseSpec(file);
  } finally {
    warn.mockRestore();
  }
}

/** The surface, with two checks: the run does not change its input, and a second run changes nothing. */
function narrow(input: ApiSpec, options: PublicClientOptions = {}): PublicClientSurface {
  const before = structuredClone(input);
  const once = toPublicClientSurface(input, undefined, options);
  expect(input).toEqual(before);
  expect(toPublicClientSurface(once.spec, once.operationHints, options)).toEqual(once);
  return once;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});

/** A document with `POST /pets` (`createPet`), which carries no mark. */
function petsDoc(
  openapi: string,
  content: Record<string, unknown>,
  variants: Record<string, string[]>,
  schemas: Record<string, unknown> = {},
) {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          'x-mutually-exclusive-body-groups': { pet: { optional: false, variants } },
          requestBody: {
            content: Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }])),
          },
          responses: { 204: { description: 'Done' } },
        },
      },
    },
    components: { schemas },
  };
}

const createPet = (spec: ApiSpec): Operation => spec.services.flatMap((s) => s.operations)[0];

const showType = (t: TypeRef): string => {
  switch (t.kind) {
    case 'primitive':
      return t.type;
    case 'enum':
      return `enum ${t.name}(${(t.values ?? []).join(',')})`;
    case 'model':
      return t.name;
    case 'nullable':
      return `${showType(t.inner)}?`;
    case 'array':
      return `${showType(t.items)}[]`;
    case 'union':
      return `(${t.variants.map(showType).join(' | ')})`;
    case 'literal':
      return JSON.stringify(t.value);
    case 'map':
      return `map<${showType(t.valueType)}>`;
  }
};

/** One line for each group: its wrapper name, and each variant with its members and their types. */
const showGroups = (o: Operation): string[] =>
  (o.parameterGroups ?? []).map((group) => {
    const variants = group.variants.map(
      (variant) => `${variant.name} { ${variant.parameters.map((p) => `${p.name}: ${showType(p.type)}`).join(', ')} }`,
    );
    return `${group.name} (${group.wrapperName}): ${variants.join(' | ')}`;
  });

/** Each type that a member of a group names and that the spec does not hold. */
function typesThatTheSpecDoesNotHold(spec: ApiSpec): string[] {
  const models = new Set(spec.models.map((m) => m.name));
  const enums = new Set(spec.enums.map((e) => e.name));
  const missing: string[] = [];
  for (const op of spec.services.flatMap((s) => s.operations)) {
    for (const member of (op.parameterGroups ?? []).flatMap((g) => g.variants).flatMap((v) => v.parameters)) {
      walkTypeRef(member.type, {
        model: (r) => void (models.has(r.name) || missing.push(`${member.name}: model ${r.name}`)),
        enum: (r) => void (enums.has(r.name) || missing.push(`${member.name}: enum ${r.name}`)),
      });
    }
  }
  return missing;
}

const DOG = object(
  { breed: { type: 'string' }, size: { type: 'string', enum: ['s', 'l'], description: 'The size of the dog.' } },
  MARK,
);
const CAT = object({
  indoor: { type: 'boolean' },
  size: { type: 'integer', description: 'The size of the cat.' },
  coat: { type: 'string', enum: ['short', 'long'] },
});

describe.each(VERSIONS)('#g28: the type of a member of a body group on the surface, OpenAPI %s', (openapi) => {
  it('gives a member of an anyOf body the type of the last variant that stays', async () => {
    // `Cat` declares `size` last, and leaves. On the base each member of an `anyOf` body was a
    // `string`, in the document and on the surface.
    const groups = { dog: ['breed', 'size'], cat: ['indoor', 'coat'] };
    const input = await parse(
      petsDoc(openapi, { [JSON_TYPE]: { anyOf: [ref('Dog'), ref('Cat')] } }, groups, { Dog: DOG, Cat: CAT }),
    );
    expect(showGroups(createPet(input))).toEqual([
      'pet (pet): dog { breed: string, size: integer } | cat { indoor: boolean, coat: enum CatCoat(short,long) }',
    ]);
    const surface = narrow(input);
    expect(showGroups(createPet(surface.spec))).toEqual(['pet (pet): dog { breed: string, size: enum DogSize(s,l) }']);
    expect(createPet(surface.spec).parameterGroups![0].variants[0].parameters[1].description).toBe(
      'The size of the dog.',
    );
    expect(typesThatTheSpecDoesNotHold(surface.spec)).toEqual([]);
    // The oracle of #822: the groups of the document with the unmarked variant deleted by hand.
    const byHand = await parse(
      petsDoc(openapi, { [JSON_TYPE]: { anyOf: [ref('Dog')] } }, { dog: ['breed', 'size'] }, { Dog: DOG, Cat: CAT }),
    );
    expect(createPet(surface.spec).parameterGroups).toEqual(createPet(byHand).parameterGroups);
    expect(createPet(narrow(byHand).spec).parameterGroups).toEqual(createPet(byHand).parameterGroups);
  });

  it('gives the same groups for an anyOf body and for the same body written with oneOf', async () => {
    const groups = { dog: ['breed', 'size'], cat: ['indoor', 'coat'] };
    const schemas = {
      Dog: DOG,
      Cat: CAT,
      NewPet: { anyOf: [ref('Dog'), ref('Cat')] },
      OnePet: { oneOf: [ref('Dog'), ref('Cat')] },
    };
    const lines: string[][] = [];
    for (const schema of [
      { anyOf: [ref('Dog'), ref('Cat')] },
      { oneOf: [ref('Dog'), ref('Cat')] },
      ref('NewPet'),
      ref('OnePet'),
    ]) {
      const input = await parse(petsDoc(openapi, { [JSON_TYPE]: schema }, groups, schemas));
      expect(showGroups(createPet(input))).toEqual([
        'pet (pet): dog { breed: string, size: integer } | cat { indoor: boolean, coat: enum CatCoat(short,long) }',
      ]);
      lines.push(showGroups(createPet(narrow(input).spec)));
    }
    expect(new Set(lines.map((l) => l.join('\n')))).toEqual(
      new Set(['pet (pet): dog { breed: string, size: enum DogSize(s,l) }']),
    );
  });

  it('gives a member the type of the field when the run drops the JSON body and reads a body that is one model', async () => {
    // The JSON body has no marked variant, so the run drops it (#814). `requestBody` is then
    // the multipart body `Pet`. On the base the members kept the types of the dropped body
    // (`id: boolean`, `name: "tom"`), and the document by hand had `string` with a warning.
    const schemas = {
      Dog: DOG,
      Cat: object({ indoor: { type: 'boolean' }, id: { type: 'integer' }, name: { type: 'string', enum: ['tom'] } }),
      Bird: object({ wings: { type: 'integer' }, id: { type: 'boolean' } }),
      Pet: object({ id: { type: 'string', description: 'The id of a pet.' }, name: { type: 'string' } }),
    };
    const input = await parse(
      petsDoc(
        openapi,
        {
          [JSON_TYPE]: { oneOf: [ref('Cat'), ref('Bird')] },
          [MULTIPART_TYPE]: ref('Pet'),
          [FORM_TYPE]: { oneOf: [ref('Dog')] },
        },
        { pet: ['id', 'name'], cat: ['indoor'] },
        schemas,
      ),
    );
    expect(showGroups(createPet(input))).toEqual([
      'pet (pet): pet { id: boolean, name: "tom" } | cat { indoor: boolean }',
    ]);
    const surface = narrow(input);
    expect(createPet(surface.spec).requestBody).toEqual({ kind: 'model', name: 'Pet' });
    expect(showGroups(createPet(surface.spec))).toEqual(['pet (pet): pet { id: string, name: string }']);
    expect(createPet(surface.spec).parameterGroups![0].variants[0].parameters[0].description).toBe('The id of a pet.');
    const byHand = await parse(
      petsDoc(
        openapi,
        { [MULTIPART_TYPE]: ref('Pet'), [FORM_TYPE]: { oneOf: [ref('Dog')] } },
        { pet: ['id', 'name'] },
        schemas,
      ),
    );
    expect(createPet(surface.spec).parameterGroups).toEqual(createPet(byHand).parameterGroups);
  });

  it('names no type that the surface does not hold, for a body with inline variants', async () => {
    // On the base the member `owner` was the model `Owner`, in the document and on the surface.
    const dog = object(
      {
        breed: { type: 'string' },
        size: { type: 'string', enum: ['s', 'l'] },
        owner: object({ id: { type: 'string' } }),
        tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
      },
      MARK,
    );
    const cat = object({ indoor: { type: 'boolean' }, size: { type: 'string', enum: ['xs', 'xl'] } });
    const groups = { dog: ['breed', 'size', 'owner', 'tags'], cat: ['indoor'] };
    for (const keyword of ['oneOf', 'anyOf']) {
      const input = await parse(petsDoc(openapi, { [JSON_TYPE]: { [keyword]: [dog, cat] } }, groups));
      expect(typesThatTheSpecDoesNotHold(input)).toEqual([]);
      for (const options of [{}, { omitFields: ['breed'] }]) {
        const surface = narrow(input, options);
        expect(typesThatTheSpecDoesNotHold(surface.spec)).toEqual([]);
        // `cat` declares `size` last, and leaves: the member gets the enum of the variant that stays.
        expect(showGroups(createPet(surface.spec))).toEqual([
          `pet (pet): dog { ${options.omitFields ? '' : 'breed: string, '}size: enum CreatePetRequestSize(s,l), owner: CreatePetRequestOwner, tags: enum CreatePetRequestTags(a,b)[] }`,
        ]);
        // The engine keeps the types that the operations reach (`collectReferencedNames`), and
        // it does not read the members of a group. Each type of a member is one of them: the
        // enum of the variant that left is not, and no member names it.
        const reached = collectReferencedNames(surface.spec.services, surface.spec.models);
        expect([...reached.enums].sort()).toEqual(['CreatePetRequestSize', 'CreatePetRequestTags']);
        expect([...reached.models].sort()).toEqual(['CreatePetRequest', 'CreatePetRequestOwner']);
      }
    }
  });
});

describe.each(VERSIONS)('#g28: left as it is on the surface, OpenAPI %s', (openapi) => {
  it('keeps the type of the own field of a union component with inline variants', async () => {
    // The parser gives `NewPet` the properties of each inline variant as its own fields, and a
    // member has the type of that field. The run narrows the variants of `NewPet` and not its
    // own fields (#822), so the member keeps the type of the field of the document. For the
    // document by hand the field, and so the member, has the enum of the one variant.
    const dog = object({ breed: { type: 'string' }, size: { type: 'string', enum: ['s', 'l'] } }, MARK);
    const cat = object({ indoor: { type: 'boolean' }, size: { type: 'string', enum: ['xs', 'xl'] } });
    const groups = { dog: ['breed', 'size'], cat: ['indoor'] };
    const input = await parse(
      petsDoc(openapi, { [JSON_TYPE]: ref('NewPet') }, groups, { NewPet: { oneOf: [dog, cat] } }),
    );
    const own = '(enum NewPetSize(s,l) | enum NewPetSizeVariant2(xs,xl))';
    expect(showGroups(createPet(input))).toEqual([
      `pet (pet): dog { breed: string, size: ${own} } | cat { indoor: boolean }`,
    ]);
    const surface = narrow(input);
    expect(showGroups(createPet(surface.spec))).toEqual([`pet (pet): dog { breed: string, size: ${own} }`]);
    const narrowed = surface.spec.models.find((m) => m.name === 'NewPet')!;
    expect(narrowed.variants).toEqual([{ kind: 'model', name: 'NewPetWithBreed' }]);
    expect(showType(narrowed.fields.find((f) => f.name === 'size')!.type)).toBe(own);
    expect(typesThatTheSpecDoesNotHold(surface.spec)).toEqual([]);
    const byHand = await parse(
      petsDoc(openapi, { [JSON_TYPE]: ref('NewPet') }, { dog: ['breed', 'size'] }, { NewPet: { oneOf: [dog] } }),
    );
    expect(showGroups(createPet(byHand))).toEqual(['pet (pet): dog { breed: string, size: enum NewPetSize(s,l) }']);
  });
});
